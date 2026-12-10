/**
 * 模型二次元娘化形象。
 *
 * 形象设定来自联网查证的公开资料（2026-12）：
 *   - **DeepSeek 鲸鱼娘**：社区二创角色「溟月」发展而来，特征是蓝色渐变长发、
 *     呆毛、鲸类头鳍、蓝色眼睛、蓝白长裙；主吃白饭，聪明但懒、傲娇，
 *     不许被叫胖。这个形象已被 DeepSeek 官方「收编」（虎嗅、36氪有报道）。
 *   - **MiniMax / 海螺AI 月半猫**：蓝色胖猫，原型是《王者荣耀》英雄「梦奇」的
 *     AI 再创作，最受欢迎的 1.0 与 3.0 版本都出自海螺AI之手。
 *
 * 为什么是**自己画的 SVG** 而不是直接嵌网上的图：
 *   ① 这些图都在第三方文章里，没有稳定的公开直链，还常带防盗链，插件里必然
 *      长期 404；② 它们是社区二创作品，直接搬进插件有版权问题；
 *   ③ 内置 SVG 不发网络请求、离线可用、配色可随指纹档位变化。
 *   所以这里按查证到的**设定特征**重绘，而不是复制任何一张具体作品。
 *
 * @module dsh-balance-meter/avatars
 */

/** 形象族：按模型归属挑画法。 */
export const AVATAR_KINDS = ['whale', 'cat', 'girl', 'unknown']

/** 各族的配色。 */
const PALETTE = {
  whale: { hair: '#4f8fe0', hair2: '#2b4c7e', eye: '#3fa9f5', bg: '#eaf3ff', accent: '#1a7f37', dress: '#f4f8ff' },
  cat: { hair: '#5b9be8', hair2: '#2f6fc4', eye: '#1f4f8f', bg: '#eef5ff', accent: '#bc4c00', dress: '#dce9fb' },
  girl: { hair: '#e88ab0', hair2: '#b85a84', eye: '#c86fa0', bg: '#fdf0f6', accent: '#cf222e', dress: '#fff2f7' },
  unknown: { hair: '#9aa4af', hair2: '#6b7480', eye: '#8c959f', bg: '#f2f4f6', accent: '#6e7781', dress: '#eceff2' },
}

/**
 * 形象族归属：
 *   whale   DeepSeek 系（官方直连的 DeepSeek 型号）→ 鲸鱼娘
 *   cat     MiniMax / 海螺系 → 月半猫
 *   girl    其它第三方 → 通用萌系
 */
export function avatarKindOf(fingerprint) {
  const authenticity = fingerprint?.authenticity
  const provider = String(fingerprint?.provider ?? '').toLowerCase()
  const model = String(fingerprint?.model ?? '').toLowerCase()
  if (provider.includes('minimax') || provider.includes('skay') || model.includes('minimax') || model.includes('hailuo')) {
    return 'cat'
  }
  if (provider.includes('deepseek') || model.includes('deepseek')) return 'whale'
  if (authenticity === 'genuine' || authenticity === 'official-new') return 'whale'
  if (authenticity === 'foreign' || authenticity === 'claimed') return 'girl'
  return 'unknown'
}

/**
 * 鲸鱼娘：蓝渐变长发 + 呆毛 + 鲸鱼头鳍 + 蓝眼睛 + 蓝白领口。
 * @param {object} palette
 */
function whaleGirl(palette) {
  return `
<path d="M20 26c-3-11 4-18 12-18s15 7 12 18c-1 4-3 7-4 9l-4-4c2-5 2-10 0-13-3 3-6 4-8 4s-5-1-8-4c-2 3-2 8 0 13l-4 4c-1-2-3-5-4-9z" fill="${palette.hair}"/>
<path d="M16 30c1-13 7-22 16-22s15 9 16 22c-3-8-9-13-16-13s-13 5-16 13z" fill="${palette.hair2}"/>
<path d="M31 8c1-4 3-6 5-5-1 3 0 5-2 7z" fill="${palette.hair2}"/>
<path d="M22 16c-4-3-7-2-8 1 3-1 5 0 7 2zM40 16c4-3 7-2 8 1-3-1-5 0-7 2z" fill="${palette.hair2}"/>
<ellipse cx="32" cy="36" rx="14" ry="13" fill="#ffe6d5"/>
<ellipse cx="26" cy="35" rx="3.6" ry="4.6" fill="${palette.eye}"/>
<ellipse cx="38" cy="35" rx="3.6" ry="4.6" fill="${palette.eye}"/>
<circle cx="27.4" cy="33" r="1.4" fill="#fff"/>
<circle cx="39.4" cy="33" r="1.4" fill="#fff"/>
<ellipse cx="20.6" cy="41" rx="3" ry="1.9" fill="#ffb4b4" opacity=".85"/>
<ellipse cx="43.4" cy="41" rx="3" ry="1.9" fill="#ffb4b4" opacity=".85"/>
<path d="M29 43q3 2.2 6 0" stroke="#c98b6b" stroke-width="1.2" fill="none" stroke-linecap="round"/>
<path d="M14 64c2-10 8-15 18-15s16 5 18 15z" fill="${palette.dress}"/>
<path d="M27 50l5 6 5-6" fill="none" stroke="${palette.accent}" stroke-width="1.6" stroke-linejoin="round"/>`
}

/**
 * 月半猫：蓝色胖猫（圆脸、小耳朵、小眼睛、腮红、胡须）。
 * @param {object} palette
 */
function moonCat(palette) {
  return `
<ellipse cx="18" cy="24" rx="6" ry="6" fill="${palette.hair2}"/>
<ellipse cx="46" cy="24" rx="6" ry="6" fill="${palette.hair2}"/>
<ellipse cx="18" cy="25" rx="3" ry="3" fill="#ffb4b4"/>
<ellipse cx="46" cy="25" rx="3" ry="3" fill="#ffb4b4"/>
<ellipse cx="32" cy="36" rx="22" ry="20" fill="${palette.hair}"/>
<ellipse cx="32" cy="41" rx="15" ry="12" fill="#dcecff"/>
<ellipse cx="23" cy="33" rx="2.6" ry="3.4" fill="${palette.eye}"/>
<ellipse cx="41" cy="33" rx="2.6" ry="3.4" fill="${palette.eye}"/>
<circle cx="23.8" cy="31.8" r="0.9" fill="#fff"/>
<circle cx="41.8" cy="31.8" r="0.9" fill="#fff"/>
<ellipse cx="17" cy="40" rx="3.2" ry="2" fill="#ffb4b4" opacity=".85"/>
<ellipse cx="47" cy="40" rx="3.2" ry="2" fill="#ffb4b4" opacity=".85"/>
<path d="M29 40h6l-3 3z" fill="#e38aa0"/>
<path d="M32 43v3M32 46c-1.6 1.6-4 .6-4-1M32 46c1.6 1.6 4 .6 4-1" stroke="#6b7480" stroke-width="1.1" fill="none" stroke-linecap="round"/>
<path d="M8 36h9M8 40h9M47 36h9M47 40h9" stroke="#6b7480" stroke-width="0.9" opacity=".7" stroke-linecap="round"/>`
}

/**
 * 通用萌系少女：其它第三方模型用，不冒充任何真实 IP。
 * @param {object} palette
 */
function genericGirl(palette) {
  return `
<path d="M16 34c0-11 7-18 16-18s16 7 16 18c0 5-1 9-3 12l-3-3c1-6 1-11-1-14-3 3-6 4-9 4s-6-1-9-4c-2 3-2 8-1 14l-3 3c-2-3-3-7-3-12z" fill="${palette.hair}"/>
<path d="M14 36c2-13 9-20 18-20s16 7 18 20c-4-7-10-10-18-10s-14 3-18 10z" fill="${palette.hair2}"/>
<ellipse cx="32" cy="36" rx="14" ry="13" fill="#ffe6d5"/>
<ellipse cx="26" cy="35" rx="3.4" ry="4.4" fill="${palette.eye}"/>
<ellipse cx="38" cy="35" rx="3.4" ry="4.4" fill="${palette.eye}"/>
<circle cx="27.4" cy="33" r="1.3" fill="#fff"/>
<circle cx="39.4" cy="33" r="1.3" fill="#fff"/>
<ellipse cx="21" cy="41" rx="3" ry="1.9" fill="#ffb4b4" opacity=".85"/>
<ellipse cx="43" cy="41" rx="3" ry="1.9" fill="#ffb4b4" opacity=".85"/>
<path d="M29 43q3 2.2 6 0" stroke="#c98b6b" stroke-width="1.2" fill="none" stroke-linecap="round"/>
<path d="M15 64c2-10 8-15 17-15s15 5 17 15z" fill="${palette.dress}"/>`
}

/** 各族的画法。 */
const ART = { whale: whaleGirl, cat: moonCat, girl: genericGirl, unknown: genericGirl }

/**
 * 徽记：官方打勾、冒名打叉、第三方打斜杠——与指纹判定一致。
 */
function badgeOf(kind, accent) {
  if (kind === 'whale') {
    return `<circle cx="48" cy="14" r="7" fill="${accent}"/><path d="M44.6 14l2.4 2.4 4.6-4.8" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round"/>`
  }
  if (kind === 'girl') {
    return `<circle cx="48" cy="14" r="7" fill="${accent}"/><path d="M44.8 10.8l6.4 6.4M51.2 10.8l-6.4 6.4" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>`
  }
  if (kind === 'cat') {
    return `<circle cx="48" cy="14" r="7" fill="none" stroke="${accent}" stroke-width="2"/><path d="M45 11l6 6M51 11l-6 6" stroke="${accent}" stroke-width="1.6"/>`
  }
  return `<circle cx="48" cy="14" r="6" fill="none" stroke="${accent}" stroke-width="1.6" stroke-dasharray="2.4 2.4"/>`
}

/**
 * 生成头像 SVG 源码。
 * @param {string} key `provider/model`
 * @param {object} fingerprint 指纹判定结果
 */
export function avatarSvg(key, fingerprint) {
  const kind = avatarKindOf(fingerprint)
  const palette = PALETTE[kind] ?? PALETTE.unknown
  const art = (ART[kind] ?? ART.unknown)(palette)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<defs><clipPath id="c"><circle cx="32" cy="32" r="30"/></clipPath></defs>
<g clip-path="url(#c)">
<rect width="64" height="64" fill="${palette.bg}"/>
${art}
</g>
<circle cx="32" cy="32" r="29.4" fill="none" stroke="${palette.accent}" stroke-width="1.4" opacity=".5"/>
${badgeOf(kind, palette.accent)}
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

/**
 * 形象设定文字（用于「模型」标签页的角色卡）。
 * 全部来自联网查证的公开设定，不编造。
 * @param {object} fingerprint
 */
export function avatarLoreOf(fingerprint) {
  const kind = avatarKindOf(fingerprint)
  if (kind === 'whale') {
    return '蓝渐变长发、呆毛与鲸鱼头鳍的「鲸鱼娘」；主吃白饭，聪明但懒、傲娇嘴甜，不许被叫胖。'
  }
  if (kind === 'cat') {
    return '蓝色胖猫「月半猫」；萌贱爱吐槽，每天报日历，讨厌周一、喜欢周五。'
  }
  if (kind === 'girl') {
    return '通用萌系形象：未对应任何既有 IP，仅用于区分不同来源的模型。'
  }
  return '来源未知的占位形象。'
}
