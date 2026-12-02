import { WebSocket, WebSocketServer } from 'ws';
import { createClient, LiveTranscriptionEvents } from '@deepgram/sdk';
import dotenv from 'dotenv';
dotenv.config();

const DEEPGRAM_API_KEY =
  process.env.DEEPGRAM_API_KEY ||
  '8db50845e951f4d27e920901a1b20468d51d5407';

export function attachCustomTranscriberWS(server) {
  const wss = new WebSocketServer({ server, path: '/api/custom-transcriber' });
  const deepgram = createClient(DEEPGRAM_API_KEY);

  wss.on('connection', (ws) => {
    console.log('🟢 WebSocket connection opened from Vapi');
    let dgLive = null;
    const closeTranscriber = () => {
      const connection = dgLive;
      dgLive = null;
      if (connection?.isConnected()) connection.requestClose();
      else connection?.disconnect();
    };

    ws.on('message', (msg, isBinary) => {
      if (!isBinary) {
        let obj;
        try {
          obj = JSON.parse(msg.toString());
        } catch (err) {
          console.error('❌ Invalid JSON from client:', err);
          return;
        }

        if (obj?.type === 'start' && !dgLive) {
          const channels = obj.channels ?? 2;
          console.log('🚀 Received "start" — initializing Deepgram live transcription');
          dgLive = deepgram.listen.live({
            encoding: obj.encoding || 'linear16',
            sample_rate: obj.sampleRate || 16000,
            channels,
            model: 'nova-3',
            language: obj.language || 'en',
            punctuate: true,
            smart_format: true,
            interim_results: false,
            multichannel: channels > 1,
          });

          dgLive.on(LiveTranscriptionEvents.Open, () =>
            console.log('✅ Deepgram WS connection opened')
          );
          dgLive.on(LiveTranscriptionEvents.Error, (err) =>
            console.error('❌ Deepgram error:', err)
          );
          dgLive.on(LiveTranscriptionEvents.Close, (ev) =>
            console.log('🛑 Deepgram connection closed:', ev)
          );

          dgLive.on(LiveTranscriptionEvents.Transcript, (event) => {
            const transcript = event.channel?.alternatives?.[0]?.transcript?.trim();
            const channelIndex = event.channel_index?.[0] ?? (channels === 1 ? 0 : undefined);
            // Vapi puts the caller on channel 0 and the assistant on channel 1.
            if (!event.is_final || !transcript || channelIndex !== 0 ||
                !dgLive || ws.readyState !== WebSocket.OPEN) return;

            ws.send(JSON.stringify({
              type: 'transcriber-response',
              transcription: transcript,
              channel: 'customer',
              transcriptType: 'final',
            }));
          });

        } else if (obj?.type === 'stop') {
          console.log('🛑 Received stop from client');
          closeTranscriber();
        }
      } else {
        if (dgLive && dgLive.send) {
          dgLive.send(msg);
        } else {
          console.warn('⚠ Audio chunk received before Deepgram stream ready — dropped');
        }
      }
    });

    ws.on('close', () => {
      console.log('❌ WebSocket connection closed by client; closing Deepgram stream');
      closeTranscriber();
    });

    ws.on('error', (err) => {
      console.error('WebSocket error:', err);
      closeTranscriber();
    });
  });
}
