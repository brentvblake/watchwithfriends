/* =========================================================================
 * Watch Party - connection codes
 *
 * Two machines behind home routers cannot find each other unaided, and we run
 * no signalling server, so the WebRTC handshake is done by hand: the host
 * produces a code, sends it over whatever chat they already use, and the guest
 * pastes it back. Two codes in total - an offer out, an answer back - because
 * WebRTC needs both halves.
 *
 * An SDP offer is several kilobytes of mostly boilerplate, which nobody wants
 * to paste, so a code is deflate-compressed and base64url-encoded. A realistic
 * offer comes out around 550-1200 characters: long, but well inside a chat
 * message.
 *
 * Pure data in, pure data out. Identical on Linux and Windows.
 * ========================================================================= */

/** Marks our codes and carries a version, so a future format can be detected. */
export const CODE_PREFIX = 'wwf1:';

/** The kinds of code there are. */
export const OFFER = 'offer';
export const ANSWER = 'answer';

/**
 * Raised when a pasted code cannot be used. The message is shown to the
 * person who pasted it, so it says what to do rather than what went wrong
 * internally.
 */
export class BadCodeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BadCodeError';
  }
}

/* ------------------------------------------------------------- base64url */

function bytesToBase64Url(bytes) {
  let binary = '';
  // Built one character at a time rather than with a spread, which blows the
  // argument limit on large inputs.
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(text) {
  const normalised = text.replace(/-/g, '+').replace(/_/g, '/');
  // Padding is stripped when encoding; atob wants it back.
  const padded = normalised + '='.repeat((4 - (normalised.length % 4)) % 4);

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/* ----------------------------------------------------------- compression */

/**
 * Push bytes through a compression stream and read the result.
 *
 * The writer's promises are deliberately swallowed. On malformed input they
 * reject, and since the error we actually care about comes back when reading
 * the output, an unawaited rejection here would surface as an unhandled
 * rejection in the console rather than as our own error message.
 */
async function pump(stream, bytes) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});

  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

async function deflate(bytes) {
  return pump(new CompressionStream('deflate-raw'), bytes);
}

async function inflate(bytes) {
  return pump(new DecompressionStream('deflate-raw'), bytes);
}

/* ----------------------------------------------------------------- codec */

/**
 * Turn a local description into a code to paste into a chat window.
 *
 * @param {{type: string, sdp: string}} signal
 * @returns {Promise<string>}
 */
export async function encodeSignal(signal) {
  if (!signal || (signal.type !== OFFER && signal.type !== ANSWER)) {
    throw new BadCodeError(`a signal must be an ${OFFER} or an ${ANSWER}`);
  }
  if (typeof signal.sdp !== 'string' || signal.sdp.length === 0) {
    throw new BadCodeError('a signal must carry an SDP');
  }

  const json = JSON.stringify({ t: signal.type, sdp: signal.sdp });
  const packed = await deflate(new TextEncoder().encode(json));

  return CODE_PREFIX + bytesToBase64Url(packed);
}

/**
 * Read a code someone pasted in.
 *
 * Tolerates the whitespace and stray newlines that copying out of a chat
 * window tends to add.
 *
 * @param {string} code
 * @returns {Promise<{type: string, sdp: string}>}
 * @throws {BadCodeError} with a message meant for the person who pasted it
 */
export async function decodeSignal(code) {
  if (typeof code !== 'string' || code.trim().length === 0) {
    throw new BadCodeError('Paste the code your friend sent you.');
  }

  // Chat clients wrap long strings, and people select a trailing space.
  const cleaned = code.trim().replace(/\s+/g, '');

  if (!cleaned.startsWith(CODE_PREFIX)) {
    throw new BadCodeError(
      'That does not look like a Watch Party code - it should start with "wwf1:".',
    );
  }

  const body = cleaned.slice(CODE_PREFIX.length);
  if (body.length === 0) {
    throw new BadCodeError('That code is empty - check you copied all of it.');
  }

  let json;
  try {
    const packed = base64UrlToBytes(body);
    json = new TextDecoder().decode(await inflate(packed));
  } catch {
    // Truncation is by far the most likely cause: chat clients and
    // double-click selection both tend to clip the end.
    throw new BadCodeError(
      'That code looks damaged or incomplete - copy the whole thing and try again.',
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new BadCodeError('That code looks damaged - copy the whole thing and try again.');
  }

  if (parsed?.t !== OFFER && parsed?.t !== ANSWER) {
    throw new BadCodeError('That code is not a Watch Party connection code.');
  }
  if (typeof parsed.sdp !== 'string' || parsed.sdp.length === 0) {
    throw new BadCodeError('That code is missing its connection details.');
  }

  return { type: parsed.t, sdp: parsed.sdp };
}

/**
 * Check a code is the kind we are waiting for, so pasting an offer where an
 * answer belongs says so plainly instead of failing deep inside WebRTC.
 */
export function expectKind(signal, wanted) {
  if (signal.type === wanted) return signal;

  const explanation =
    wanted === ANSWER
      ? 'This is the code you sent out, not the one your friend sent back.'
      : 'This is a reply code. Paste it into the window that is waiting for it.';

  throw new BadCodeError(explanation);
}
