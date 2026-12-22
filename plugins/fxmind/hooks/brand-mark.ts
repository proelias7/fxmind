// The fxmind mark: the brain of docs/assets/logo.png with its FX plate, drawn as one mask over a flat fill so the
// faint and tilted copies (settings, agent panel) and the theme's turn of the fill keep working. The fill is the
// accent the theme turns (mint in the fxmind theme), the plate is cut out and the letters stay in the fill.
export const MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><mask id="kem">' +
  '<g fill="#fff"><circle cx="31" cy="32" r="17"/><circle cx="50" cy="26" r="18"/><circle cx="69" cy="32" r="17"/>' +
  '<circle cx="20" cy="52" r="15"/><circle cx="80" cy="52" r="15"/><circle cx="30" cy="71" r="16"/>' +
  '<circle cx="70" cy="71" r="16"/><circle cx="50" cy="77" r="15"/><rect x="22" y="28" width="56" height="48"/></g>' +
  '<path d="M50 7V33M50 69V93" stroke="#000" stroke-width="3.5" stroke-linecap="round" fill="none"/>' +
  '<rect x="18" y="35" width="64" height="31" rx="7" fill="#000"/>' +
  '<text x="50" y="60" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="27" font-weight="800" letter-spacing="1" fill="#fff">FX</text>' +
  '</mask></defs><g mask="url(#kem)"><rect width="100" height="100" fill="#a79cf7"/></g></svg>'

// Shared background for all FXMIND panels: only a faint wash of the theme's accent toward the right edge. The dots,
// circuit lines and the tilted mark it used to carry sat behind labels and buttons and fought their colours, so the
// panels are now a flat surface; text always lies on one even tone.
const textureCache = new Map<string, string>()

/** A quiet, theme-aware wash, the same across every view. Nothing in it is drawn behind text at more than 6%. */
export function textureSvg(width: number, height: number, accent = '#92b9a8'): string {
  const key = `${width}:${height}:${accent}`
  const cached = textureCache.get(key)
  if (cached) return cached
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMaxYMid slice">` +
    `<defs><linearGradient id="fxwash"><stop offset=".55" stop-color="${accent}" stop-opacity="0"/><stop offset="1" stop-color="${accent}" stop-opacity=".06"/></linearGradient></defs>` +
    `<rect width="${width}" height="${height}" fill="url(#fxwash)"/></svg>`
  if (textureCache.size >= 16) textureCache.clear()
  textureCache.set(key, svg)
  return svg
}

// Same material, scaled to the panel's real height.
export const TEXTURE_SVG = textureSvg(960, 96)
export const TEXTURE_TALL_SVG = textureSvg(960, 160)
