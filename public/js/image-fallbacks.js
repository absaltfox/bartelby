// Shared image fallback behavior (docs/ui-template-standards.md "Image
// fallbacks").
//
// - An image with data-fallback-message that fails is replaced by
//   <div class="no-image">message</div>, whether or not it also carries
//   data-hide-on-image-error. The document reader's page images rely on this
//   so a failed page shows "Image not available" instead of a broken-image
//   icon (#72).
// - An image with only data-hide-on-image-error is hidden.
// - The message is written with textContent, never as markup.
// - The listener runs in the capture phase, because `error` does not bubble;
//   that also covers later pages whose data-src is swapped in afterwards.
//   Images that already failed before this script ran (it loads from the
//   footer) are handled by a sweep at start-up.

(function() {
  function showFallback(image, message) {
    var container = image.parentElement;
    if (!container) return;
    var fallback = document.createElement('div');
    fallback.className = 'no-image';
    fallback.textContent = message;
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    container.appendChild(fallback);
  }

  function handleBrokenImage(image) {
    if (!(image instanceof HTMLImageElement)) return;
    var fallbackMessage = image.getAttribute('data-fallback-message');
    if (fallbackMessage) {
      showFallback(image, fallbackMessage);
      return;
    }
    if (image.hasAttribute('data-hide-on-image-error')) {
      image.classList.add('is-hidden');
    }
  }

  function hasFailedAlready(image) {
    var src = image.getAttribute('src');
    return !!src && image.complete && image.naturalWidth === 0;
  }

  document.addEventListener('error', function(event) {
    handleBrokenImage(event.target);
  }, true);

  var images = document.querySelectorAll('img');
  for (var i = 0; i < images.length; i += 1) {
    if (hasFailedAlready(images[i])) handleBrokenImage(images[i]);
  }
})();
