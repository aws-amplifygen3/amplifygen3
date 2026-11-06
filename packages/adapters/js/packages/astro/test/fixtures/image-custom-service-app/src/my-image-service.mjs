/**
 * A minimal external image service: it hands image URLs to a third-party CDN and
 * does no local transform, so Amplify's optimizer is never involved.
 */
export default {
  validateOptions: (options) => options,
  getURL(options) {
    const src = typeof options.src === "string" ? options.src : options.src.src;
    const params = new URLSearchParams({ image: src });
    if (options.width) params.append("width", String(options.width));
    return `https://cdn.example.com/transform?${params}`;
  },
  getHTMLAttributes(options) {
    const { src, width, height, ...attrs } = options;
    return { ...attrs, width, height };
  },
  getSrcSet: () => [],
};
