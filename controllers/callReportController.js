import axios from "axios";
import { createHash } from "node:crypto";
import { AccessToken } from "livekit-server-sdk";
import dotenv from "dotenv";
import { mongooseConnection } from "../config/mongooseConfig.js";
import { CallReportModel } from "../models/callrReportModel.js";
import { AssistantOwnershipModel } from "../models/assistantOwnershipModel.js";

dotenv.config();

const FALLBACK_BACKEND_URL = "https://talkypie-backend-v3.onrender.com";
const defaultVapiApiKey = process.env.DEFAULT_VAPI_PRIVATE_KEY;

const assistantOwnerCache = new Map(); // key: assistantId => owner info
const assistantSyncs = new Map();

function matchesManagedSettings(actual, desired) {
  if (Array.isArray(desired)) {
    return (
      Array.isArray(actual) &&
      actual.length === desired.length &&
      desired.every((value, index) =>
        matchesManagedSettings(actual[index], value),
      )
    );
  }
  if (desired !== null && typeof desired === "object") {
    return Object.entries(desired).every(([key, value]) =>
      matchesManagedSettings(actual?.[key], value),
    );
  }
  return actual === desired;
}

function buildProfileKey({ userId, childName, age, gender }) {
  return `${userId}:${childName}-${age || "na"}-${gender || "na"}`
    .trim()
    .toLowerCase();
}

async function upsertAssistantOwnership({
  assistantId,
  profileKey,
  childName,
  userId,
  userEmail,
  webhookUrl,
  configFingerprint,
}) {
  await AssistantOwnershipModel.updateOne(
    { assistantId, userId },
    {
      $set: {
        assistantId,
        profileKey,
        childName,
        userId,
        userEmail,
        webhookUrl: webhookUrl || "",
        configFingerprint,
      },
    },
    { upsert: true },
  );

  assistantOwnerCache.set(assistantId, { userId, userEmail });
}

function buildCustomPrompt({
  interests,
  currentLearning,
  customPrompt,
  prompt,
}) {
  let contextPrompt = "";
  if (interests) {
    contextPrompt += `Child's Interests & Preferences: ${interests}\n`;
  }
  if (currentLearning) {
    contextPrompt += `Current Learning in School: ${currentLearning}\n`;
  }
  if (customPrompt) {
    contextPrompt += `${customPrompt}\n`;
  }

  let finalPrompt = `You are a kid assistant, who helps engage kids in a fun playful manner.
Please be concise in your responses. Use very simple language that kids can understand and use short sentences.
${contextPrompt}Make sure to stay friendly and supportive.`;

  if (prompt) {
    finalPrompt = `${prompt}\n${contextPrompt}Make sure to stay friendly and supportive.`;
  }

  return finalPrompt;
}

function getAssistantIdFromReport(payload) {
  return (
    payload?.assistantId ||
    payload?.message?.assistantId ||
    payload?.message?.call?.assistantId ||
    payload?.message?.assistant?.id ||
    payload?.call?.assistantId ||
    payload?.assistant?.id ||
    null
  );
}
function normalizeBaseUrl(url) {
  return String(url || "").replace(/\/+$/, "");
}

function getRuntimeBackendUrl(req) {
  if (process.env.BACKEND_URL) {
    console.log(process.env.BACKEND_URL);
    return normalizeBaseUrl(process.env.BACKEND_URL);
  }

  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const protocol = forwardedProto || req.protocol || "http";
  const host = req.get("host");

  if (!host) {
    return normalizeBaseUrl(FALLBACK_BACKEND_URL);
  }

  return normalizeBaseUrl(`${protocol}://${host}`);
}

function toWebsocketUrl(httpUrl) {
  if (httpUrl.startsWith("https://")) {
    return `wss://${httpUrl.slice("https://".length)}`;
  }
  if (httpUrl.startsWith("http://")) {
    return `ws://${httpUrl.slice("http://".length)}`;
  }
  return httpUrl;
}

export const createAssistant = async (req, res) => {
  let {
    childName,
    age,
    gender,
    customPrompt,
    vapiKey,
    prompt,
    toyName,
    customTranscript,
    interests,
    currentLearning,
  } = req.body;

  const profileKey = buildProfileKey({
    userId: req.user.id,
    childName,
    age,
    gender,
  });

  if (!childName) {
    return res.status(400).json({ error: "childName is required" });
  }

  if (!vapiKey || vapiKey === "null") {
    vapiKey = defaultVapiApiKey;
  }

  const previousSync = assistantSyncs.get(profileKey);
  let finishSync;
  const currentSync = new Promise((resolve) => {
    finishSync = resolve;
  });
  assistantSyncs.set(profileKey, currentSync);

  try {
    await previousSync;
    await mongooseConnection();
    const runtimeBackendUrl = normalizeBaseUrl(
      process.env.BACKEND_URL || FALLBACK_BACKEND_URL,
    );
    const webhookUrl = `${runtimeBackendUrl}/vapi/end-call-report`;

    const existingOwnership = await AssistantOwnershipModel.findOne({
      profileKey,
      userId: req.user.id,
    })
      .sort({ updatedAt: -1 })
      .lean();

    const websocketUrl = `${toWebsocketUrl(runtimeBackendUrl)}/api/custom-transcriber`;
    const transcriptionSetup = customTranscript
      ? {
          provider: "custom-transcriber",
          server: { url: websocketUrl },
        }
      : {
          provider: "deepgram",
          model: "nova-3",
          language: "en-IN",
          // Admit quieter recognized speech without accepting every noise fragment.
          confidenceThreshold: 0.25,
        };

    const finalPrompt = buildCustomPrompt({
      interests,
      currentLearning,
      customPrompt,
      prompt,
    });

    const settings = {
      name: `Eva-${childName}`,
      model: {
        provider: "openai",
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: finalPrompt,
          },
        ],
        temperature: 0.3,
      },
      silenceTimeoutSeconds: 30,
      voice: {
        voiceId: "Emma",
        provider: "vapi",
        speed: 1,
      },
      transcriber: transcriptionSetup,
      stopSpeakingPlan: {
        numWords: 0,
        voiceSeconds: 0.18,
        backoffSeconds: 0.6,
        acknowledgementPhrases: ["mm-hmm", "uh-huh", "yeah", "okay", "right"],
      },
      firstMessage: `Hi ${childName || "there"}! I am ${
        toyName || "Eva"
      }! How can I assist you today?`,
      firstMessageMode: "assistant-speaks-first",
      serverMessages: ["end-of-call-report", "function-call"],
      server: {
        url: webhookUrl,
      },
    };
    const configFingerprint = createHash("sha256")
      .update(JSON.stringify([vapiKey, settings]))
      .digest("hex");
    const options = {
      headers: { Authorization: `Bearer ${vapiKey}` },
      timeout: 15000,
    };
    const endpoint = "https://api.vapi.ai/assistant";
    let assistantId = existingOwnership?.assistantId;
    let message = "Existing assistant reused";
    let reused = Boolean(assistantId);

    if (
      assistantId &&
      existingOwnership.configFingerprint !== configFingerprint
    ) {
      const url = `${endpoint}/${assistantId}`;
      try {
        const { data: currentSettings } = await axios.get(url, options);
        const changes = {};
        for (const [key, value] of Object.entries(settings)) {
          const current = currentSettings[key];
          if (matchesManagedSettings(current, value)) continue;
          const canKeepProviderOptions =
            current &&
            ["model", "voice", "transcriber", "server"].includes(key) &&
            current.provider === value.provider;
          changes[key] = canKeepProviderOptions
            ? { ...current, ...value }
            : value;
        }
        if (Object.keys(changes).length) {
          await axios.patch(url, changes, options);
          message = "Existing assistant updated";
        }
      } catch (error) {
        if (error.response?.status !== 404) throw error;
        assistantId = undefined;
        reused = false;
      }
    }
    if (!assistantId) {
      const { data } = await axios.post(endpoint, settings, options);
      assistantId = data.id;
      message = "New assistant created";
    }

    if (!reused || existingOwnership.configFingerprint !== configFingerprint) {
      await upsertAssistantOwnership({
        assistantId,
        profileKey,
        childName,
        userId: req.user.id,
        userEmail: req.user.email,
        webhookUrl,
        configFingerprint,
      });
    } else {
      assistantOwnerCache.set(assistantId, {
        userId: req.user.id,
        userEmail: req.user.email,
      });
    }

    res.status(200).json({
      assistantId,
      reused,
      finalPrompt,
      message,
    });
  } catch (error) {
    console.error(
      "Error creating assistant:",
      error.response?.data || error.message,
    );
    const upstreamStatus = error.response?.status;
    if (upstreamStatus === 401) {
      return res.status(401).json({ error: "Invalid VAPI private key" });
    }
    if (upstreamStatus === 402) {
      return res.status(402).json({ error: "VAPI credits exhausted" });
    }
    return res.status(500).json({ error: "Failed to create assistant" });
  } finally {
    finishSync();
    if (assistantSyncs.get(profileKey) === currentSync)
      assistantSyncs.delete(profileKey);
  }
};

export const storeCallReport = async (req, res) => {
  try {
    console.log("Hi I'm called from the /vapi/end-call-report");
    console.log("Full webhook payload:", JSON.stringify(req.body, null, 2));
    await mongooseConnection();

    if (req.body?.message?.type !== "end-of-call-report") {
      return res.status(400).json({ error: "Invalid message type" });
    }

    const callReport = req.body.message || req.body;
    const assistantId = getAssistantIdFromReport(req.body);
    console.log("assistat id", assistantId);
    if (!assistantId) {
      return res
        .status(400)
        .json({ error: "assistantId not found in call report" });
    }

    let owner = assistantOwnerCache.get(assistantId);
    console.log("owner is ", owner);
    if (!owner) {
      const ownershipRecord = await AssistantOwnershipModel.findOne({
        assistantId,
      }).lean();

      if (!ownershipRecord) {
        return res.status(404).json({
          error: "No ownership mapping found for this assistant",
        });
      }

      owner = {
        userId: ownershipRecord.userId,
        userEmail: ownershipRecord.userEmail,
      };
      assistantOwnerCache.set(assistantId, owner);
    }

    const val = await CallReportModel.create({
      ...callReport,
      assistantId,
      userId: owner.userId,
      userEmail: owner.userEmail,
    });
    console.log("stored value is ", val);
    return res.status(200).json({ message: "Call report stored successfully" });
  } catch (error) {
    console.error("Error storing call report:", error);
    return res.status(500).json({ error: "Failed to store call report" });
  }
};

export const getSessions = async (req, res) => {
  try {
    await mongooseConnection();

    const userId = req.user.id;
    const ownershipRecords = await AssistantOwnershipModel.find({
      userId,
    })
      .select("assistantId -_id")
      .lean();
    console.log(ownershipRecords);
    const ownedAssistantIds = ownershipRecords
      .map((record) => record.assistantId)
      .filter(Boolean);

    const orMatch = [{ userId }];
    if (ownedAssistantIds.length > 0) {
      orMatch.push({ assistantId: { $in: ownedAssistantIds } });
      orMatch.push({ "call.assistantId": { $in: ownedAssistantIds } });
      orMatch.push({ "assistant.id": { $in: ownedAssistantIds } });
    }

    const result = await CallReportModel.aggregate([
      { $match: { $or: orMatch } },
      {
        $project: {
          timestamp: { $ifNull: ["$timestamp", "$call.createdAt"] },
          cost: { $ifNull: ["$cost", "$costBreakdown.total"] },
          durationSeconds: {
            $ifNull: [
              "$durationSeconds",
              {
                $cond: [
                  { $ifNull: ["$durationMs", false] },
                  { $divide: ["$durationMs", 1000] },
                  0,
                ],
              },
            ],
          },
          summary: { $ifNull: ["$summary", "$analysis.summary"] },
          recordingUrl: {
            $ifNull: ["$recordingUrl", "$artifact.recordingUrl"],
          },
          callId: { $ifNull: ["$callId", "$call.id"] },
          durationMinutes: {
            $ifNull: [
              "$durationMinutes",
              {
                $cond: [
                  { $ifNull: ["$durationSeconds", false] },
                  { $divide: ["$durationSeconds", 60] },
                  0,
                ],
              },
            ],
          },
        },
      },
      {
        $facet: {
          data: [
            { $sort: { timestamp: -1 } },
            { $limit: 20 },
            {
              $project: {
                timestamp: 1,
                cost: 1,
                durationSeconds: 1,
                summary: 1,
                recordingUrl: 1,
                callId: 1,
              },
            },
          ],
          totals: [
            {
              $group: {
                _id: null,
                totalCost: { $sum: "$cost" },
                totalMinutes: { $sum: "$durationMinutes" },
                totalSessions: { $sum: 1 },
              },
            },
          ],
        },
      },
    ]);

    const callData = result[0]?.data || [];
    // Stored Vapi recording URLs point to private storage. Resolve a fresh
    // signed download URL on the server so the existing audio player can use it.
    await Promise.all(
      callData.map(async (session) => {
        const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
        let callId = session.callId;
        delete session.callId;
        if (!uuidPattern.test(callId || "")) {
          try {
            callId = new URL(session.recordingUrl).pathname
              .split("/")
              .pop()
              .slice(0, 36);
          } catch {
            callId = null;
          }
        }
        if (!uuidPattern.test(callId || "")) {
          session.recordingUrl = null;
          return;
        }
        try {
          const recording = await axios.get(
            `https://api.vapi.ai/call/${callId}/mono-recording`,
            {
              headers: { Authorization: `Bearer ${defaultVapiApiKey}` },
              maxRedirects: 0,
              responseType: "stream",
              timeout: 10000,
              validateStatus: (status) => status === 302,
            },
          );
          recording.data.destroy();
          const signedUrl = new URL(recording.headers.location);
          session.recordingUrl =
            signedUrl.protocol === "https:" ? signedUrl.href : null;
        } catch (error) {
          error.response?.data?.destroy?.();
          session.recordingUrl = null;
          console.error("Failed to retrieve session recording", {
            callId,
            status: error.response?.status,
            code: error.code,
          });
        }
      }),
    );
    const totals = result[0]?.totals[0] || {
      totalCost: 0,
      totalMinutes: 0,
      totalSessions: 0,
    };

    res.set("Cache-Control", "private, no-store");
    return res.status(200).json({ callData, ...totals });
  } catch (error) {
    console.error("Error getting sessions:", error);
    return res.status(500).json({ error: "Failed to get sessions" });
  }
};

export const createLiveKitToken = async (req, res) => {
  try {
    const roomName = `talkypie-room-${req.user.id}`;
    const participantName = `talkypie-user-${req.user.id}`;

    const at = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      {
        identity: participantName,
        ttl: "10m",
      },
    );
    at.addGrant({ roomJoin: true, room: roomName });

    const token = await at.toJwt();
    return res.status(200).json({ token, roomName, participantName });
  } catch (error) {
    console.error("Error creating LiveKit token:", error);
    return res.status(500).json({ error: "Failed to create LiveKit token" });
  }
};
