const WebSocket = require('ws');

const V1_EVENT_TYPES = {
  SESSION_CREATE: 'session.create',
  SESSION_UPDATE: 'session.update',
  RESPONSE_CREATE: 'response.create',
  RESPONSE_CANCEL: 'response.cancel',
  INPUT_AUDIO_BUFFER_APPEND: 'input_audio_buffer.append',
  INPUT_AUDIO_BUFFER_CLEAR: 'input_audio_buffer.clear',
  INPUT_AUDIO_BUFFER_COMMIT: 'input_audio_buffer.commit',
  CONVERSATION_ITEM_CREATE: 'conversation.item.create',
  CONVERSATION_ITEM_TRUNCATE: 'conversation.item.truncate',
  CONVERSATION_ITEM_DELETE: 'conversation.item.delete',
};

const V2_EVENT_TYPES = {
  SESSION_CREATED: 'session.created',
  SESSION_UPDATE: 'session.update',
  CONVERSATION_CREATED: 'conversation.created',
  INPUT_AUDIO_BUFFER_APPEND: 'input_audio_buffer.append',
  INPUT_AUDIO_BUFFER_CLEAR: 'input_audio_buffer.clear',
  INPUT_AUDIO_BUFFER_COMMIT: 'input_audio_buffer.commit',
  INPUT_AUDIO_BUFFER_COMMITTED: 'input_audio_buffer.committed',
  CONVERSATION_ITEM_CREATED: 'conversation.item.created',
  CONVERSATION_ITEM_INPUT_AUDIO_TRANSCRIPTION_COMPLETED: 'conversation.item.input_audio_transcription.completed',
  RESPONSE_CREATED: 'response.created',
  RESPONSE_OUTPUT_ITEM_ADDED: 'response.output_item.added',
  RESPONSE_CONTENT_PART_ADDED: 'response.content_part.added',
  RESPONSE_AUDIO_DELTA: 'response.audio.delta',
  RESPONSE_AUDIO_DONE: 'response.audio.done',
  RESPONSE_TEXT_DELTA: 'response.text.delta',
  RESPONSE_TEXT_DONE: 'response.text.done',
  RESPONSE_FUNCTION_CALL_ARGUMENTS_DELTA: 'response.function_call_arguments.delta',
  RESPONSE_FUNCTION_CALL_ARGUMENTS_DONE: 'response.function_call_arguments.done',
  RESPONSE_DONE: 'response.done',
  ERROR: 'error',
};

const V1_AUDIO_SAMPLE_RATE = 24000;
const V1_AUDIO_CHANNELS = 1;
const V1_AUDIO_BYTES_PER_SAMPLE = 2;

let opusEncoder = null;
let opusDecoder = null;

function loadOpus() {
  if (opusEncoder && opusDecoder) return true;
  try {
    const OpusEncoder = require('@discordjs/opus').OpusEncoder;
    const OpusDecoder = require('@discordjs/opus').OpusDecoder;
    opusEncoder = new OpusEncoder(V1_AUDIO_SAMPLE_RATE, V1_AUDIO_CHANNELS);
    opusDecoder = new OpusDecoder(V1_AUDIO_SAMPLE_RATE, V1_AUDIO_CHANNELS);
    return true;
  } catch {
    return false;
  }
}

function encodeOpus(pcmBuffer) {
  if (loadOpus() && opusEncoder) {
    const encoded = opusEncoder.encode(pcmBuffer, 960);
    return Buffer.from(encoded);
  }
  const frameSize = 960;
  const numFrames = Math.floor(pcmBuffer.length / (frameSize * V1_AUDIO_BYTES_PER_SAMPLE));
  const output = [];
  for (let i = 0; i < numFrames; i++) {
    const start = i * frameSize * V1_AUDIO_BYTES_PER_SAMPLE;
    const frame = pcmBuffer.subarray(start, start + frameSize * V1_AUDIO_BYTES_PER_SAMPLE);
    output.push(frame);
  }
  return Buffer.concat(output);
}

function decodeOpus(opusBuffer) {
  if (loadOpus() && opusDecoder) {
    const decoded = opusDecoder.decode(opusBuffer, 960);
    return Buffer.from(decoded);
  }
  return opusBuffer;
}

function base64ToBuffer(b64) {
  return Buffer.from(b64, 'base64');
}

function bufferToBase64(buf) {
  return buf.toString('base64');
}

function pcmToOpusBase64(pcmBase64) {
  const pcm = base64ToBuffer(pcmBase64);
  const opus = encodeOpus(pcm);
  return bufferToBase64(opus);
}

function opusBase64ToPcm(opusBase64) {
  const opus = base64ToBuffer(opusBase64);
  const pcm = decodeOpus(opus);
  return bufferToBase64(pcm);
}

function translateSessionUpdate(v2) {
  const session = { ...v2.session };
  if (session.tools && Array.isArray(session.tools)) {
    const tools = session.tools;
    delete session.tools;
    const events = [{ type: V2_EVENT_TYPES.SESSION_UPDATE, session }];
    for (const tool of tools) {
      events.push({
        type: 'conversation.item.create',
        item: {
          type: 'function_call',
          name: tool.name,
          arguments: JSON.stringify(tool.parameters || {}),
          call_id: `tool_${tool.name}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        },
      });
    }
    return events;
  }
  return [{ type: V2_EVENT_TYPES.SESSION_UPDATE, session }];
}

function translateV1ToV2(message) {
  const events = [];
  switch (message.type) {
    case V1_EVENT_TYPES.SESSION_UPDATE:
      return translateSessionUpdate(message);
    case V1_EVENT_TYPES.SESSION_CREATE: {
      const session = { ...message.session };
      if (session.tools && Array.isArray(session.tools)) {
        const tools = session.tools;
        delete session.tools;
        events.push({ type: V2_EVENT_TYPES.SESSION_UPDATE, session });
        for (const tool of tools) {
          events.push({
            type: 'conversation.item.create',
            item: {
              type: 'function_call',
              name: tool.name,
              arguments: JSON.stringify(tool.parameters || {}),
              call_id: `tool_${tool.name}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            },
          });
        }
        return events;
      }
      events.push({ type: V2_EVENT_TYPES.SESSION_UPDATE, session });
      return events;
    }
    case V1_EVENT_TYPES.RESPONSE_CREATE: {
      const response = { ...message.response };
      if (response.tools && Array.isArray(response.tools)) {
        delete response.tools;
      }
      events.push({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: response.instructions || '' }],
        },
      });
      events.push({ type: V2_EVENT_TYPES.RESPONSE_CREATE, response });
      return events;
    }
    case V1_EVENT_TYPES.INPUT_AUDIO_BUFFER_APPEND:
      return [{ ...message, audio: pcmToOpusBase64(message.audio) }];
    case V1_EVENT_TYPES.CONVERSATION_ITEM_CREATE: {
      const item = { ...message.item };
      if (item.type === 'function_call' && item.arguments) {
        item.arguments = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments);
      }
      return [{ ...message, item }];
    }
    default:
      return [message];
  }
}

function translateV2ToV1(message) {
  const v1 = { ...message };
  switch (message.type) {
    case V2_EVENT_TYPES.SESSION_CREATED:
      v1.type = V1_EVENT_TYPES.SESSION_CREATE;
      return v1;
    case V2_EVENT_TYPES.SESSION_UPDATE:
      v1.type = V1_EVENT_TYPES.SESSION_UPDATE;
      return v1;
    case V2_EVENT_TYPES.CONVERSATION_CREATED:
      return null;
    case V2_EVENT_TYPES.INPUT_AUDIO_BUFFER_APPEND:
      v1.audio = opusBase64ToPcm(message.audio);
      return v1;
    case V2_EVENT_TYPES.INPUT_AUDIO_BUFFER_CLEAR:
      v1.type = V1_EVENT_TYPES.INPUT_AUDIO_BUFFER_CLEAR;
      return v1;
    case V2_EVENT_TYPES.INPUT_AUDIO_BUFFER_COMMITTED:
      v1.type = V1_EVENT_TYPES.INPUT_AUDIO_BUFFER_COMMIT;
      return v1;
    case V2_EVENT_TYPES.CONVERSATION_ITEM_CREATED:
      v1.type = V1_EVENT_TYPES.CONVERSATION_ITEM_CREATE;
      return v1;
    case V2_EVENT_TYPES.RESPONSE_CREATED:
      v1.type = V1_EVENT_TYPES.RESPONSE_CREATE;
      return v1;
    case V2_EVENT_TYPES.RESPONSE_OUTPUT_ITEM_ADDED:
      if (message.item && message.item.type === 'function_call') {
        return {
          type: 'response.function_call',
          call_id: message.item.call_id,
          name: message.item.name,
          arguments: '',
          response_id: message.response_id,
          output_index: message.output_index,
          item_id: message.item_id,
        };
      }
      return null;
    case V2_EVENT_TYPES.RESPONSE_FUNCTION_CALL_ARGUMENTS_DELTA:
      return {
        type: 'response.function_call',
        call_id: message.call_id,
        name: message.name,
        arguments: message.delta,
        response_id: message.response_id,
        output_index: message.output_index,
        item_id: message.item_id,
      };
    case V2_EVENT_TYPES.RESPONSE_FUNCTION_CALL_ARGUMENTS_DONE:
      return {
        type: 'response.function_call',
        call_id: message.call_id,
        name: message.name,
        arguments: '',
        response_id: message.response_id,
        output_index: message.output_index,
        item_id: message.item_id,
      };
    case V2_EVENT_TYPES.RESPONSE_AUDIO_DELTA:
      return {
        ...v1,
        type: 'response.audio.delta',
        audio: opusBase64ToPcm(message.delta),
      };
    case V2_EVENT_TYPES.RESPONSE_AUDIO_DONE:
      return { ...v1, type: 'response.audio.done' };
    case V2_EVENT_TYPES.RESPONSE_TEXT_DELTA:
      return { ...v1, type: 'response.text.delta' };
    case V2_EVENT_TYPES.RESPONSE_TEXT_DONE:
      return { ...v1, type: 'response.text.done' };
    case V2_EVENT_TYPES.RESPONSE_DONE:
      v1.type = 'response.done';
      return v1;
    case V2_EVENT_TYPES.ERROR:
      v1.type = 'error';
      return v1;
    default:
      return v1;
  }
}

function forward(message) {
  return message;
}

const translator = {
  V1_EVENT_TYPES,
  V2_EVENT_TYPES,
  translateV1ToV2,
  translateV2ToV1,
  forward,
  encodeOpus,
  decodeOpus,
  pcmToOpusBase64,
  opusBase64ToPcm,
};

module.exports = translator;
