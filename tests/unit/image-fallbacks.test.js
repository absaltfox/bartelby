'use strict';

// Regression test for #72 (intent 261220-iiif-images-panel, FR5.1–FR5.4):
// public/js/image-fallbacks.js only acted on images with
// data-hide-on-image-error, so the document reader's page image (which has
// only data-fallback-message) kept the browser's broken-image icon, and an
// image that failed before the script ran was never handled.
//
// Drives the real script in a vm context with a hand-made DOM (no jsdom in
// the project), modelled on tests/unit/collection-panel-hash-routing.test.js.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../../public/js/image-fallbacks.js'), 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add(c) { set.add(c); },
    remove(c) { set.delete(c); },
    contains(c) { return set.has(c); }
  };
}

function makeContainer() {
  const container = {
    childNodes: [],
    innerHTMLWrites: [],
    get firstChild() { return this.childNodes[0] || null; },
    appendChild(node) { node.parentElement = container; this.childNodes.push(node); return node; },
    removeChild(node) {
      this.childNodes = this.childNodes.filter((n) => n !== node);
      node.parentElement = null;
      return node;
    },
    set innerHTML(value) { this.innerHTMLWrites.push(value); this.childNodes = [{ html: value }]; },
    get innerHTML() { return ''; }
  };
  return container;
}

function setup() {
  function HTMLImageElement() {}
  const listeners = [];
  const images = [];

  function makeImage(attrs, state) {
    const img = Object.create(HTMLImageElement.prototype);
    img.attrs = Object.assign({}, attrs);
    img.classList = makeClassList();
    img.complete = !!(state && state.complete);
    img.naturalWidth = state && typeof state.naturalWidth === 'number' ? state.naturalWidth : 0;
    img.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(img.attrs, name) ? img.attrs[name] : null);
    img.hasAttribute = (name) => Object.prototype.hasOwnProperty.call(img.attrs, name);
    const container = makeContainer();
    container.appendChild(img);
    images.push(img);
    return img;
  }

  const document = {
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
    querySelectorAll(selector) { return selector === 'img' ? images.slice() : []; },
    createElement(tag) {
      return { tagName: tag.toUpperCase(), className: '', textContent: '' };
    }
  };

  function run() {
    vm.runInNewContext(SOURCE, { document, window: {}, HTMLImageElement, console }, {
      filename: 'public/js/image-fallbacks.js'
    });
  }

  function fireError(img) {
    listeners.filter((l) => l.type === 'error').forEach((l) => l.fn({ target: img }));
  }

  return { makeImage, run, fireError, listeners };
}

// Read before the script runs: a replaced image loses its parent.
function containerOf(img) {
  return img.parentElement;
}

describe('image-fallbacks.js', () => {
  test('replaces a failed image that has only data-fallback-message with the fallback text (FR5.1, FR5.4)', () => {
    const env = setup();
    const img = env.makeImage({ src: '/iiif-images/1/1', 'data-fallback-message': 'Image not available' }, { complete: false });
    const container = containerOf(img);
    env.run();
    env.fireError(img);
    expect(container.childNodes).toHaveLength(1);
    expect(container.childNodes[0].className).toBe('no-image');
    expect(container.childNodes[0].textContent).toBe('Image not available');
  });

  test('hides a failed image that has only data-hide-on-image-error, as before', () => {
    const env = setup();
    const img = env.makeImage({ src: '/x.jpg', 'data-hide-on-image-error': '' }, { complete: false });
    const container = containerOf(img);
    env.run();
    env.fireError(img);
    expect(img.classList.contains('is-hidden')).toBe(true);
    expect(container.childNodes).toEqual([img]);
  });

  test('handles an image that already failed before the script ran (FR5.2)', () => {
    const env = setup();
    const failed = env.makeImage({ src: '/iiif-images/1/1', 'data-fallback-message': 'Image not available' }, { complete: true, naturalWidth: 0 });
    const failedContainer = containerOf(failed);
    const loaded = env.makeImage({ src: '/ok.jpg', 'data-fallback-message': 'Image not available' }, { complete: true, naturalWidth: 640 });
    const loadedContainer = containerOf(loaded);
    const hiddenOnly = env.makeImage({ src: '/broken.jpg', 'data-hide-on-image-error': '' }, { complete: true, naturalWidth: 0 });
    env.run();
    expect(failedContainer.childNodes[0].className).toBe('no-image');
    expect(failedContainer.childNodes[0].textContent).toBe('Image not available');
    expect(loadedContainer.childNodes).toEqual([loaded]);
    expect(hiddenOnly.classList.contains('is-hidden')).toBe(true);
  });

  test('leaves alone a lazy page with no src yet, then handles it when its swapped-in src fails (FR5.2)', () => {
    const env = setup();
    const lazy = env.makeImage({ 'data-src': '/iiif-images/1/2', 'data-fallback-message': 'Image not available' }, { complete: true, naturalWidth: 0 });
    const container = containerOf(lazy);
    env.run();
    expect(container.childNodes).toEqual([lazy]);

    lazy.attrs.src = '/iiif-images/1/2';
    delete lazy.attrs['data-src'];
    env.fireError(lazy);
    expect(container.childNodes[0].className).toBe('no-image');
  });

  test('writes the message as text, never as markup (FR5.3)', () => {
    const env = setup();
    const message = '<img src=x data-evil>';
    const img = env.makeImage({ src: '/x.jpg', 'data-hide-on-image-error': '', 'data-fallback-message': message }, { complete: false });
    const container = containerOf(img);
    env.run();
    env.fireError(img);
    expect(container.innerHTMLWrites).toEqual([]);
    expect(container.childNodes).toHaveLength(1);
    expect(container.childNodes[0].textContent).toBe(message);
  });

  test('listens for error in the capture phase', () => {
    const env = setup();
    env.run();
    expect(env.listeners.some((l) => l.type === 'error' && l.capture === true)).toBe(true);
  });
});
