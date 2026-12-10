/**
 * 模型二次元形象：给每个模型一个头像。
 *
 * 为什么是**内联 SVG** 而不是图片文件：
 *   - 插件是「源码即产物」，加二进制资源会让安装链路多一层；
 *   - SVG 可以跟着模型配色走，一个模板参数化出不同形象；
 *   - data URI 直接塞进 `<img src>`，没有额外网络请求，也没有跨源问题。
 *
 * 形象按**模型的真实身份**分档，而不是按名字乱配——指纹判成「冒名」的模型，
 * 头像也要跟着不一样，不然用户看到一张官方脸却配着第三方价格。
 *
 * @module dsh-balance-meter/avatars
 */

/** 形象档位：官方、冒名、第三方、未知。 */
export const AVATAR_KINDS = ['official', 'claimed', 'third-party', 'unknown']

/** 每档的发色与瞳色。 */
const PALETTE = {
  official: { hair: '#2b4c7e', hair2: '#1b3358', eye: '#3fa9f5', bg: '#e8f2ff', accent: '#1a7f37' },
  claimed: { hair: '#6b4a8f', hair2: '#432c5e', eye: '#c77dff', bg: '#f3ecff', accent: '#cf222e' },
  'third-party': { hair: '#7a5236', hair2: '#4e3320', eye: '#e08a3c', bg: '#fdf1e4', accent: '#bc4c00' },
  unknown: { hair: '#6e7781', hair2: '#41474f', eye: '#8c959f', bg: '#f0f2f4', accent: '#6e7781' },
}

/**
 * 头像造型模板。共用一个脸型，靠发型与配色区分模型家族：
 *   'bob'    短直发（flash 系）
 *   'long'   长直发（pro 系）
 *   'twin'   双马尾（别名/新角色）
 *   'short'  短发（第三方/未知）
 */
const HAIR = {
  bob: `
    <path d="M14 30c0-9 7-15 18-15s18 6 18 15c0 5-1 9-2 12l-3-3c1-6 0-11-4-14-3 4-2 9-2 14 0 1-4-3-7-6-9-2 5-3 12-3 18l-3 3c-1-4-1-8-1-12z" fill="HAIR"/>
    <path d="M12 32c2-12 9-18 20-18s18 6 20 18c-4-6-10-9-20-9s-16 3-20 9z" fill="HAIR2"/>`,
  long: `
    <path d="M13 31c0-10 8-16 19-16s19 6 19 16v22l-5-2V34c0-6-4-10-14-10S24 28 24 34v17l-5 2V31z" fill="HAIR"/>
    <path d="M11 33c2-13 10-19 21-19s19 6 21 19c-4-7-11-10-21-10s-17 3-21 10z" fill="HAIR2"/>
    <path d="M22 27c3-3 9-4 14-2-2-4-11-5-14 2z" fill="HAIR2"/>`,
  twin: `
    <path d="M18 28c0-8 5-13 14-13s14 5 14 13c0 6-2 10-4 13l-3-4c1-3 1-7 0-10-3 3-7 4-11 4s-8-1-11-4c-1 3-1 7 0 10l-3 4c-2-3-2-7-2-13z" fill="HAIR"/>
    <path d="M13 22c-5 2-7 9-5 16 1 4 4 6 6 5-3-6-3-14-1-21zM39 22c5 2 7 9 5 16-1 4-4 6-6 5 3-6 3-14 1-21z" fill="HAIR2"/>
    <path d="M16 29c3-7 9-10 16-10s13 3 16 10c-4-4-10-6-16-6s-12 2-16 6z" fill="HAIR2"/>`,
  short: `
    <path d="M15 31c0-9 7-15 17-15s17 6 17 15c0 4-1 7-2 10l-3-3c1-5 0-9-3-12-2 3 2 5 6 5 11l-3 3c-1-3-1-6-1-9-2-4-6-6-11-6s-9 2-11 6c0 3 0 6-1 9l-3-3c-1-3-2-6-2-10z" fill="HAIR"/>
    <path d="M13 33c2-11 9-16 19-16s17 5 19 16c-4-6-10-8-19-8s-15 2-19 8z" fill="HAIR2"/>`,
}

/**
 * 取模型的头像档位。
 * @param {{authenticity?: string, verdict?: string, channel?: string, canonical?: string}} fingerprint
 */
export function avatarKindOf(fingerprint) {
  const authenticity = fingerprint?.authenticity
  if (authenticity === 'genuine') return 'official'
  if (authenticity === 'claimed') return 'claimed'
  if (authenticity === 'official-new') return 'official'
  if (authenticity === 'foreign') return 'third-party'
  if (fingerprint?.channel === 'third-party') return 'third-party'
  if (fingerprint?.channel === 'official') return 'official'
  return 'unknown'
}

/**
 * 选发型：官方型号按家族定，其它按名字哈希取，保证同一模型永远同一张脸。
 */
function hairOf(fingerprint, key) {
  const canonical = fingerprint?.canonical ?? ''
  if (canonical.includes('pro')) return 'long'
  if (canonical.includes('flash')) return 'bob'
  if (fingerprint?.identity === 'alias') return 'twin'
  const kind = avatarKindOf(fingerprint)
  if (kind === 'official') return 'bob'
  if (kind === 'claimed') return 'twin'
  const hash = [...String(key)].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7)
  return hash % 2 === 0 ? 'short' : 'bob'
}

/**
 * 生成头像的 SVG 源码。
 * @param {string} key `provider/model`
 * @param {object} fingerprint 指纹判定结果
 */
export function avatarSvg(key, fingerprint) {
  const kind = avatarKindOf(fingerprint)
  const palette = PALETTE[kind] ?? PALETTE.unknown
  const hair = (HAIR[hairOf(fingerprint, key)] ?? HAIR.bob)
    .replace(/HAIR2/g, palette.hair2)
    .replace(/HAIR/g, palette.hair)
  // 官方脸带一枚小徽记，第三方脸带一枚警示点——一眼能分。
  const badge =
    kind === 'official'
      ? `<circle cx="46" cy="12" r="5" fill="${palette.accent}"/><path d="M43.5 12l1.8 1.8 3.4-3.6" stroke="#fff" stroke-width="1.4" fill="none" stroke-linecap="round"/>`
      : kind === 'claimed'
        ? `<path d="M46 7l5 9h-10z" fill="${palette.accent}"/><rect x="45.2" y="10" width="1.6" height="3.4" fill="#fff"/><rect x="45.2" y="14.2" width="1.6" height="1.4" fill="#fff"/>`
        : kind === 'third-party'
          ? `<circle cx="46" cy="12" r="5" fill="none" stroke="${palette.accent}" stroke-width="1.6"/><path d="M43.6 9.6l4.8 4.8M48.4 9.6l-4.8 4.8" stroke="${palette.accent}" stroke-width="1.4"/>`
          : `<circle cx="46" cy="12" r="4.4" fill="none" stroke="${palette.accent}" stroke-width="1.4" stroke-dasharray="2 2"/>`

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<defs><clipPath id="c"><circle cx="32" cy="32" r="30"/></clipPath></defs>
<g clip-path="url(#c)">
<rect width="64" height="64" fill="${palette.bg}"/>
${hair}
<ellipse cx="32" cy="36" rx="15" ry="14" fill="#ffe6d5"/>
<ellipse cx="25.5" cy="35" rx="3.4" ry="4.2" fill="${palette.eye}"/>
<ellipse cx="38.5" cy="35" rx="3.4" ry="4.2" fill="${palette.eye}"/>
<circle cx="26.8" cy="33.4" r="1.2" fill="#fff"/>
<circle cx="39.8" cy="33.4" r="1.2" fill="#fff"/>
<ellipse cx="20.5" cy="41" rx="3" ry="1.8" fill="#ffb4b4" opacity=".8"/>
<ellipse cx="43.5" cy="41" rx="3" ry="1.8" fill="#ffb4b4" opacity=".8"/>
<path d="M29 43q3 2.4 6 0" stroke="#c98b6b" stroke-width="1.2" fill="none" stroke-linecap="round"/>
</g>
<circle cx="32" cy="32" r="29.4" fill="none" stroke="${palette.accent}" stroke-width="1.4" opacity=".45"/>
${badge}
</svg>`
}

/**
 * 头像的 data URI（可直接塞进 `<img src>`）。
 * @param {string} key
 * @param {object} fingerprint
 */
export function avatarDataUri(key, fingerprint) {
  const svg = avatarSvg(key, fingerprint)
  // 只做最小转义：SVG 里的 `#` 必须编码，否则 data URI 会被截断。
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
