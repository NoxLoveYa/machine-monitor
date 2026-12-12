import test, { mock, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, writes } from './support/fake-dom.mjs';
import { enter, exit, fade, flash, reduced, rowFxFor, settled } from '../public/motion.js';

// matchMedia: one stub for the whole file; `motion.matches` is what the test flips. motion.js asks for the query once.
const motion = { matches: false, asked: 0 };
let dom;
before(() => {
  dom = installDom();
  globalThis.matchMedia = () => {
    motion.asked++;
    return motion;
  };
});
after(() => dom.restore());
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  motion.matches = false;
  dom.document.hidden = false;
});
afterEach(() => mock.timers.reset());

const attached = (tag = 'div') => {
  const el = dom.document.createElement(tag);
  dom.document.body.append(el);
  return el;
};

test('reduced: the media query is made once and only its .matches is read afterwards', () => {
  assert.equal(reduced(), false);
  motion.matches = true;
  assert.equal(reduced(), true, 'a changed preference is seen');
  reduced();
  assert.equal(motion.asked, 1);
});

test('exit: the element is marked, inert, out of the key map, and removed after the 400 ms fallback', () => {
  const el = attached();
  el.dataset.key = 'a';
  exit(el);
  assert.equal(el.dataset.key, undefined, 'a new element with the same key can be made while this one fades');
  assert.equal('exit' in el.dataset, true);
  assert.equal(el.attrs.inert, '');
  assert.equal(el.attrs['aria-hidden'], 'true');
  mock.timers.tick(399);
  assert.equal(el.isConnected, true, 'still fading');
  mock.timers.tick(1);
  assert.equal(el.isConnected, false, 'gone after 400 ms when no animationend came');
});

test('exit: its own animationend removes it at once; a child\'s or a pseudo-element\'s does not', () => {
  const el = attached();
  const child = dom.document.createElement('span');
  el.append(child);
  exit(el);
  child.dispatch('animationend');
  assert.equal(el.isConnected, true, 'the child animation ended, not the row\'s');
  el.dispatch('animationend', { pseudoElement: '::before' });
  assert.equal(el.isConnected, true, 'a ::before animation (the beam) ended, not the row\'s');
  el.dispatch('animationend');
  assert.equal(el.isConnected, false);
  assert.equal(el.listeners.animationend.length, 0, 'the listener is gone');
  mock.timers.tick(1000); // the cleared timer does nothing (and does not throw on the removed element)
});

test('exit: with reduced motion, in a hidden tab, or for an element that is not in the page, nothing fades', () => {
  motion.matches = true;
  const a = attached();
  exit(a);
  assert.equal(a.isConnected, false, 'reduced: removed at once');
  motion.matches = false;
  dom.document.hidden = true;
  const b = attached();
  exit(b);
  assert.equal(b.isConnected, false, 'hidden tab: removed at once');
  dom.document.hidden = false;
  const c = dom.document.createElement('div');
  exit(c);
  assert.equal('exit' in c.dataset, false, 'not connected: no mark, no timer');
});

test('enter, fade and flash: marks are set and cleared after their time; a still page writes nothing', () => {
  const el = attached();
  enter(el);
  assert.equal('enter' in el.dataset, true);
  mock.timers.tick(600);
  assert.equal('enter' in el.dataset, false, 'cleared after the entrance');
  fade(el);
  assert.equal('fade' in el.dataset, true);
  mock.timers.tick(300);
  assert.equal('fade' in el.dataset, false);
  flash(el, 'done');
  assert.equal(el.children.length, 1);
  assert.equal(el.children[0].dataset.fx, 'done');
  assert.equal(el.children[0].attrs['aria-hidden'], 'true');
  mock.timers.tick(1300);
  assert.equal(el.children.length, 0, 'the glow span removes itself');
  for (const still of [() => (motion.matches = true), () => { motion.matches = false; dom.document.hidden = true; }]) {
    still();
    writes.count = 0;
    enter(el);
    fade(el);
    flash(el, 'failed');
    assert.equal(writes.count, 0, 'no DOM write');
    mock.timers.tick(2000);
  }
});

test('sheen: only a job the feed saw start gets it, as a new row or as a state change; done and failed always glow', () => {
  const row = (state, key = 'm/1') => {
    const el = attached();
    el.dataset.state = state;
    el.dataset.openKey = key;
    return el;
  };
  const sheens = (el) => el.children.filter((c) => c.dataset.fx === 'sheen').length;

  const fresh = row('running');
  rowFxFor(new Set(['m/1'])).enter(fresh);
  assert.equal(sheens(fresh), 1, 'the feed saw it start');
  const old = row('running');
  rowFxFor(new Set()).enter(old);
  assert.equal(sheens(old), 0, 'a running row that is only new in the DOM (a filter changed) does not sweep');
  assert.equal('enter' in old.dataset, true, 'it still enters');
  const queued = row('queued');
  rowFxFor(new Set(['m/1'])).enter(queued);
  assert.equal(sheens(queued), 0);

  const turned = row('running');
  settled(turned, 'queued', new Set(['m/1']));
  assert.equal(sheens(turned), 1);
  const same = row('running');
  settled(same, 'queued', new Set());
  settled(same, 'queued');
  assert.equal(sheens(same), 0, 'state changed in the data but the feed has no start: no sheen');
  settled(turned, 'running', new Set(['m/1']));
  assert.equal(sheens(turned), 1, 'no change, no new effect');
  const done = row('done');
  settled(done, 'running');
  assert.equal(done.children[0].dataset.fx, 'done');
  const failed = row('failed');
  settled(failed, 'running', new Set());
  assert.equal(failed.children[0].dataset.fx, 'failed');
  const created = row('done');
  settled(created, undefined);
  assert.equal(created.children.length, 0, 'a new row enters instead');
});
