export async function mountMedia(
  mount: HTMLElement,
  format: "html" | "pdf" | "image",
  rawUrl: string,
  title: string,
  signal: AbortSignal,
): Promise<() => void> {
  let source = rawUrl;
  if (format !== "html") {
    const response = await fetch(rawUrl, { signal, redirect: "error" });
    if (!response.ok) throw new Error(`Cannot read ${title} (${response.status}).`);
    const blob = await response.blob();
    signal.throwIfAborted();
    source = URL.createObjectURL(blob);
  }

  let media: HTMLIFrameElement | HTMLImageElement;
  if (format === "image") {
    const image = document.createElement("img");
    image.alt = title;
    image.decoding = "async";
    media = image;
  } else {
    const frame = document.createElement("iframe");
    frame.title = title;
    frame.referrerPolicy = "no-referrer";
    if (format === "html") frame.setAttribute("sandbox", "allow-scripts");
    media = frame;
  }

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const ready = () => resolve();
  const failed = () => reject(new Error(`This browser could not display ${title}.`));
  const aborted = () => {
    dispose();
    reject(signal.reason);
  };
  function dispose() {
    media.remove();
    media.removeAttribute("src");
    if (format !== "html") URL.revokeObjectURL(source);
  }

  media.addEventListener("load", ready, { once: true });
  media.addEventListener("error", failed, { once: true });
  signal.addEventListener("abort", aborted, { once: true });
  try {
    signal.throwIfAborted();
    // HTML uses the response URL so its CSP applies and relative image paths keep their base.
    media.src = source;
    mount.append(media);
    await promise;
    signal.throwIfAborted();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  } finally {
    media.removeEventListener("load", ready);
    media.removeEventListener("error", failed);
    signal.removeEventListener("abort", aborted);
  }
}
