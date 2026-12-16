//
// Tests for the keyboard shortcuts.
//
// Run with:  node --test "sync-server/src/static/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  JUMP_SECONDS,
  SHORTCUT_HELP,
  isTyping,
  resolveShortcut,
  shouldPreventDefault,
} from './shortcuts.js';

const press = (key, over = {}) => ({ key, target: { tagName: 'BODY' }, ...over });

test('space and K play or pause', () => {
  for (const key of [' ', 'Spacebar', 'k', 'K']) {
    assert.deepEqual(resolveShortcut(press(key)), { action: 'toggle' }, key);
  }
});

test('J and the left arrow jump back', () => {
  for (const key of ['j', 'J', 'ArrowLeft']) {
    assert.deepEqual(resolveShortcut(press(key)), { action: 'seek', seconds: -JUMP_SECONDS });
  }
});

test('L and the right arrow jump forward', () => {
  for (const key of ['l', 'L', 'ArrowRight']) {
    assert.deepEqual(resolveShortcut(press(key)), { action: 'seek', seconds: JUMP_SECONDS });
  }
});

test('the remaining keys are what they look like', () => {
  assert.deepEqual(resolveShortcut(press('m')), { action: 'mute' });
  assert.deepEqual(resolveShortcut(press('f')), { action: 'fullscreen' });
  assert.deepEqual(resolveShortcut(press('/')), { action: 'chat' });
  assert.deepEqual(resolveShortcut(press('?')), { action: 'help' });
});

test('an unmapped key does nothing', () => {
  for (const key of ['q', 'Tab', 'Escape', '1', 'F5']) {
    assert.equal(resolveShortcut(press(key)), null, key);
  }
});

/* ------------------------------------------------------- not while typing */

test('typing in the chat box types, it does not control the video', () => {
  // A shortcut that eats your message is worse than no shortcut at all.
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(resolveShortcut(press('k', { target: { tagName } })), null, tagName);
    assert.equal(resolveShortcut(press(' ', { target: { tagName } })), null, tagName);
    assert.equal(resolveShortcut(press('/', { target: { tagName } })), null, tagName);
  }
});

test('an editable element counts as typing even when it is not an input', () => {
  const target = { tagName: 'DIV', isContentEditable: true };
  assert.equal(resolveShortcut(press('k', { target })), null);
});

test('isTyping is honest about ordinary elements', () => {
  assert.equal(isTyping({ tagName: 'BODY' }), false);
  assert.equal(isTyping({ tagName: 'DIV', isContentEditable: false }), false);
  assert.equal(isTyping(null), false);
  assert.equal(isTyping(undefined), false);
});

/* --------------------------------------------------------------- modifiers */

test('a modifier means the key was meant for something else', () => {
  // Ctrl+L is the address bar, Cmd+F is find. Hijacking those would be rude.
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    assert.equal(resolveShortcut(press('l', { [modifier]: true })), null, modifier);
    assert.equal(resolveShortcut(press('f', { [modifier]: true })), null, modifier);
  }
});

/* ---------------------------------------------------------- default action */

test('space and slash stop the browser doing its own thing', () => {
  // Space scrolls the page; / opens quick-find in some browsers.
  assert.equal(shouldPreventDefault({ action: 'toggle' }), true);
  assert.equal(shouldPreventDefault({ action: 'chat' }), true);
});

test('the rest are left alone', () => {
  for (const action of ['seek', 'mute', 'fullscreen', 'help']) {
    assert.equal(shouldPreventDefault({ action }), false, action);
  }
  assert.equal(shouldPreventDefault(null), false);
});

/* -------------------------------------------------------------------- help */

test('every shortcut that exists is documented', () => {
  // A shortcut nobody can discover may as well not be there.
  const documented = SHORTCUT_HELP.map((h) => h.keys.toLowerCase()).join(' ');

  for (const fragment of ['space', 'k', 'j', 'l', 'm', 'f', '/', '?']) {
    assert.ok(documented.includes(fragment), `${fragment} should be listed`);
  }
  assert.ok(SHORTCUT_HELP.every((h) => h.does.length > 0));
});

test('the help says which actions affect everyone', () => {
  // Pausing pauses it for your friend too, which is worth knowing before you
  // press it.
  const shared = SHORTCUT_HELP.filter((h) => /everyone/.test(h.does));
  assert.equal(shared.length, 3, 'play/pause and both jumps are shared');

  const mute = SHORTCUT_HELP.find((h) => h.keys === 'M');
  assert.match(mute.does, /only for you/);
});
