const retryDelays = [350, 1200];

export function thumbnailFor(cover) {
  return cover.replace(/^(public\/covers\/[a-f0-9]{12})-320\.webp$/, "$1-160.webp");
}

// 每张图片只保留当前请求的重试，切换作品时旧定时器自动失效。
export function loadCover(image, source, fallback = source, settled = () => {}) {
  let retries = 0;
  delete image.dataset.failedCover;
  const finish = () => {
    image.onload = image.onerror = null;
    settled();
  };
  const failed = () => {
    if (navigator.onLine && source !== fallback) {
      source = fallback;
      image.src = source;
      return;
    }
    if (navigator.onLine && retries < retryDelays.length) {
      setTimeout(() => {
        if (image.onerror === failed && image.isConnected) image.src = source;
      }, retryDelays[retries++]);
      return;
    }
    image.dataset.failedCover = fallback;
    finish();
  };
  image.onload = finish;
  image.onerror = failed;
  image.src = source;
}

export function retryFailedCovers(container) {
  container.querySelectorAll("img[data-failed-cover]").forEach((image) => {
    loadCover(image, image.dataset.failedCover);
  });
}
