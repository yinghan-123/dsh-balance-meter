/**
 * 模型形象：**真实图片**，不是画出来的矢量图。
 *
 * 三种来源，优先级从高到低：
 *   ① `config.avatarImages` 里用户自己配的图（键是 `provider/model`）——
 *      想用哪张娘化图就用哪张，插件只负责把它显示出来。
 *   ② DeepSeek 官方品牌插件里的**像素鲸鱼图集**（DSH 自带的真实 webp），
 *      按帧裁切当头像用——这是官方素材，稳定、随 DSH 一起升级。
 *   ③ 都没有时，客户端显示文字徽标（模型名首字母 + 配色），不留空白。
 *
 * 为什么图集要裁帧：官方那张 `breach-atlas.webp` 是 12 列 × 137 帧的动画图集
 * （每帧 192×108，见 dsh-client-ui-brand-official 的 renderer.ts），整张图直接
 * 当头像会变成一整片。用 CSS `background-position` 按 sprite 公式裁出单帧即可。
 *
 * @module dsh-balance-meter/avatars
 */

/**
 * 官方像素鲸鱼图集（DSH 自带，随 DSH 升级）。
 * 保留它作为兜底：官方素材永远可用，但它是像素鲸鱼、不是娘化形象，
 * 所以**默认**形象用下面的鲸鱼娘立绘。
 */
export const OFFICIAL_WHALE_ATLAS =
  '/plugins/@deepseek-ai/dsh-client-ui-brand-official/assets/breach-atlas-43c5305a3d4d.webp'

/**
 * 鲸鱼娘立绘（社区二创，**真实图片**）。
 *
 * 来源：`Small-tailqwq/dsh-deep-whale`（DSH 的鲸鱼娘皮肤插件）的
 * `orca-link/assets/source/status-character/neutral.png`，444×444 透明 PNG。
 * 创作链（该仓库 LICENSE-ARTWORK / NOTICE 明确要求保留署名）：
 *   一创：上善 —— 鲸鱼娘角色形象原作者（https://www.pixiv.net/users/62155430）
 *   二创：Small-tailqwq —— 基于上善原作的 ORCA LINK 状态立绘
 * 许可：CC BY-NC-SA 4.0（署名 / 非商业 / 相同方式共享）。
 *
 * 用 **raw 直链引用**而不是打进安装包：引用不构成再分发，但署名与
 * 非商业条款仍适用，所以 README 与界面都写明出处。
 */
export const WHALE_GIRL_ART =
  'https://raw.githubusercontent.com/Small-tailqwq/dsh-deep-whale/main/orca-link/assets/source/status-character/neutral.png'

/** 图集几何：12 列 × 137 帧，每帧 192×108（与官方 renderer.ts 的 ATLAS 一致）。 */
export const WHALE_ATLAS = { width: 192, height: 108, columns: 12, frames: 137, rows: 12 }

/** 文字徽标的配色（没有图片时用）。 */
const BADGE_COLORS = {
  whale: { bg: '#eaf3ff', fg: '#2b4c7e' },
  cat: { bg: '#eef5ff', fg: '#2f6fc4' },
  girl: { bg: '#fdf0f6', fg: '#b85a84' },
  unknown: { bg: '#f2f4f6', fg: '#6b7480' },
}

/**
 * 形象族归属：
 *   whale   DeepSeek 系 → 官方像素鲸鱼
 *   cat     MiniMax / 海螺系 → 月半猫（配图由用户给）
 *   girl    其它第三方 → 通用
 *   unknown 来源未知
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
 * 裁出图集里的某一帧，返回 CSS background 片段。
 * @param {number} frame 帧序号（0..frames-1）
 */
export function whaleFrameStyle(frame = 0) {
  const index = Math.max(0, Math.min(WHALE_ATLAS.frames - 1, Math.floor(frame)))
  const column = index % WHALE_ATLAS.columns
  const row = Math.floor(index / WHALE_ATLAS.columns)
  // sprite 定位：背景放大 N×M 倍，位置百分比 = 列/(N-1)、行/(M-1)。
  const x = (column / (WHALE_ATLAS.columns - 1)) * 100
  const y = (row / (WHALE_ATLAS.rows - 1)) * 100
  return {
    backgroundImage: `url(${OFFICIAL_WHALE_ATLAS})`,
    backgroundSize: `${WHALE_ATLAS.columns * 100}% ${WHALE_ATLAS.rows * 100}%`,
    backgroundPosition: `${x}% ${y}%`,
    backgroundRepeat: 'no-repeat',
  }
}

/**
 * 为一个模型算出形象描述。
 *
 * @param {string} key `provider/model`
 * @param {object} fingerprint 指纹判定结果
 * @param {Record<string, string>} [custom] 用户配置的图片映射
 * @returns {{kind: string, image: string|null, frame: number|null, badge: {bg: string, fg: string, text: string}}}
 */
export function avatarOf(key, fingerprint, custom) {
  const kind = avatarKindOf(fingerprint)
  const model = String(fingerprint?.model ?? key ?? '')
  const text = (model.split('/').pop() ?? model).slice(0, 2).toUpperCase() || '?'

  // ① 用户配的图优先
  const configured = custom && typeof custom === 'object' ? custom[key] : undefined
  if (typeof configured === 'string' && configured.trim() !== '') {
    return { kind, image: configured.trim(), frame: null, badge: badgeOf(kind, text) }
  }

  // ② DeepSeek 系用鲸鱼娘立绘（社区二创，真实图片，CC BY-NC-SA 4.0）
  if (kind === 'whale') {
    return { kind, image: WHALE_GIRL_ART, frame: null, badge: badgeOf(kind, text) }
  }

  // ③ 没有图片：文字徽标
  return { kind, image: null, frame: null, badge: badgeOf(kind, text) }
}

function badgeOf(kind, text) {
  const color = BADGE_COLORS[kind] ?? BADGE_COLORS.unknown
  return { bg: color.bg, fg: color.fg, text }
}

/**
 * 形象设定文字（用于「模型」标签页的角色卡）。
 * 全部来自联网查证的公开设定，不编造。
 * @param {object} fingerprint
 */
export function avatarLoreOf(fingerprint) {
  const kind = avatarKindOf(fingerprint)
  if (kind === 'whale') {
    return '鲸鱼娘：蓝发女仆、鲸鱼耳尾的社区拟人形象（原型「溟月」由上善创作，DeepSeek 女仆二创由 ZipZipPipe 完成）。本图来自 dsh-deep-whale 皮肤，CC BY-NC-SA 4.0：上善 → Small-tailqwq。可在 config.avatarImages 里换成自己的图。'
  }
  if (kind === 'cat') {
    return 'MiniMax / 海螺系。社区人气角色是蓝色胖猫「月半猫」；本插件不内置该形象，需要在 config.avatarImages 里指定图片。'
  }
  if (kind === 'girl') {
    return '第三方模型。未配置图片时显示文字徽标；可在 config.avatarImages 里为它指定图片。'
  }
  return '来源未知的模型，未配置图片。'
}
