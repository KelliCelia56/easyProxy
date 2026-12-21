/**
 * Pure WHATWG Server-Sent Events parser with streaming UTF-8 decoding.
 * Handles \r\n, \n, and \r line endings, multi-line data fields, and comments.
 */
export async function* parseSseStream(body, { onComment } = {}) {
  if (!body) return;
  const reader = typeof body.getReader === 'function' ? body.getReader() : null;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let eventId;
  let dataLines = [];
  let hasData = false;

  const flushEvent = () => {
    if (!hasData && !eventName) return null;
    const frame = {
      event: eventName || 'message',
      data: dataLines.join('\n'),
      ...(eventId !== undefined ? { id: eventId } : {})
    };
    eventName = '';
    eventId = undefined;
    dataLines = [];
    hasData = false;
    return frame;
  };

  const processLine = (line) => {
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) {
      onComment?.(line.slice(1).trimStart());
      return null;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') {
      dataLines.push(value);
      hasData = true;
    } else if (field === 'id' && !value.includes('\0')) {
      eventId = value;
    }
    return null;
  };

  const drainLines = function* (final = false) {
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const ch = buffer.charCodeAt(i);
      if (ch === 13 /* \r */) {
        if (i + 1 === buffer.length && !final) break;
        const line = buffer.slice(start, i);
        if (buffer.charCodeAt(i + 1) === 10 /* \n */) i += 1;
        start = i + 1;
        const frame = processLine(line);
        if (frame) yield frame;
      } else if (ch === 10 /* \n */) {
        const line = buffer.slice(start, i);
        start = i + 1;
        const frame = processLine(line);
        if (frame) yield frame;
      }
    }
    buffer = buffer.slice(start);
  };

  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        yield* drainLines(false);
      }
    } else {
      for await (const chunk of body) {
        const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
        buffer += decoder.decode(bytes, { stream: true });
        yield* drainLines(false);
      }
    }
    buffer += decoder.decode();
    yield* drainLines(true);
    if (buffer.length > 0) {
      const frame = processLine(buffer);
      buffer = '';
      if (frame) yield frame;
    }
    const trailing = flushEvent();
    if (trailing) yield trailing;
  } finally {
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // Ignore already-closed stream cancellation errors.
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors.
      }
    }
  }
}
