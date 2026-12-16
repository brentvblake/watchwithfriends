/* =========================================================================
 * Watch Party - keyboard shortcuts
 *
 * The keys people already reach for, borrowed from YouTube so nobody has to
 * learn anything: space or K to play and pause, J and L or the arrows to jump
 * ten seconds, M to mute, F for fullscreen.
 *
 * The thing that matters more than the keymap is knowing when *not* to act.
 * Typing "k" in the chat box must type a k, and a shortcut that eats your
 * message is worse than no shortcut at all - so the decision is a pure
 * function with its own tests rather than a condition buried in a handler.
 * ========================================================================= */

/** Seconds a single jump moves by, matching the on-screen buttons. */
export const JUMP_SECONDS = 10;

/**
 * Fields where a keystroke is text, not a command.
 *
 * `contenteditable` is included because an element can be editable without
 * being an input at all.
 */
export function isTyping(target) {
  if (!target) return false;

  const tag = (target.tagName ?? '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;

  return target.isContentEditable === true;
}

/**
 * What a keystroke means, or null for "leave it alone".
 *
 * @param {{key: string, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean,
 *          target?: object}} event
 * @returns {{action: string, seconds?: number}|null}
 */
export function resolveShortcut(event) {
  if (!event || typeof event.key !== 'string') return null;

  // A modifier means the browser or the OS is being addressed, not us.
  if (event.ctrlKey || event.metaKey || event.altKey) return null;

  if (isTyping(event.target)) return null;

  switch (event.key) {
    case ' ':
    case 'Spacebar':
    case 'k':
    case 'K':
      return { action: 'toggle' };

    case 'ArrowLeft':
    case 'j':
    case 'J':
      return { action: 'seek', seconds: -JUMP_SECONDS };

    case 'ArrowRight':
    case 'l':
    case 'L':
      return { action: 'seek', seconds: JUMP_SECONDS };

    case 'm':
    case 'M':
      return { action: 'mute' };

    case 'f':
    case 'F':
      return { action: 'fullscreen' };

    case '/':
      return { action: 'chat' };

    case '?':
      return { action: 'help' };

    default:
      return null;
  }
}

/** Whether a resolved action should stop the browser's own handling. */
export function shouldPreventDefault(resolved) {
  // Space scrolls the page and / opens quick-find, both of which would be
  // surprising here. The rest are harmless to let through.
  return resolved?.action === 'toggle' || resolved?.action === 'chat';
}

/** The list shown by the help overlay, in the order worth reading. */
export const SHORTCUT_HELP = [
  { keys: 'Space  or  K', does: 'Play or pause, for everyone' },
  { keys: 'J  or  ←', does: `Back ${JUMP_SECONDS} seconds, for everyone` },
  { keys: 'L  or  →', does: `Forward ${JUMP_SECONDS} seconds, for everyone` },
  { keys: 'M', does: 'Mute - only for you' },
  { keys: 'F', does: 'Fullscreen' },
  { keys: '/', does: 'Jump to the chat box' },
  { keys: '?', does: 'Show this list' },
];
