// 品牌层：发行主题（L1）。内核不出现任何品牌，主题只提供令牌。
// VI 来源：线上「星光狼人杀」品牌稿（金环狼头标 + 紫夜金），色值与字号层级按线上 CSS 采样对齐。

export const NIGHT_THEME = {
  key: 'star-werewolf-theme-night',
  name: '紫夜',
  tokens: {
    // 色板：夜紫承场，金色点睛，淡紫做层级，红色仅告警
    'color.bg.base': '#2A1B5E',
    'color.bg.deep': '#120A33',
    'color.violet': '#7C5CE0',
    'color.violet.soft': '#9B85F5',
    'color.special': '#F0B45A',
    'color.accent': '#F0B45A',
    'color.text.primary': '#E8E6FF',
    'color.text.muted': '#A79FD0',
    'color.warn': '#C0392B',
    'color.success': '#22C55E',
    'color.surface': 'rgba(255,255,255,0.06)',
    'color.line': 'rgba(232,230,255,0.18)',
    'color.line.violet': 'rgba(124,92,224,0.45)',
    // 形状与字体
    'radius.card': '14px',
    'radius.pill': '999px',
    'font.cn': '"Source Han Sans SC","Noto Sans SC","Microsoft YaHei",sans-serif',
    'font.display': '"Songti SC","Source Han Serif SC","Noto Serif SC",STSong,SimSun,serif',
    'font.num': 'Montserrat,"Times New Roman",serif',
    // 品牌资产：金环狼头标（透明 PNG，取自品牌母版）
    'brand.mark': '/assets/brand/mark-512.png',
    'brand.favicon': '/assets/brand/favicon.png',
  },
};

// 租户（L2）只能覆盖白名单令牌，避免运行期改动破坏布局
const OVERRIDABLE = ['color.accent', 'color.bg.base', 'color.bg.deep'];

export function themeFor(tenant = {}) {
  const tokens = { ...NIGHT_THEME.tokens };
  if (tenant.primary && /^#[0-9a-fA-F]{6}$/.test(tenant.primary)) {
    tokens['color.accent'] = tenant.primary;
  }
  return {
    theme: NIGHT_THEME.key,
    name: tenant.name || '星光狼人杀',
    subtitle: tenant.subtitle || '线下活动系统',
    eventTag: tenant.eventTag || '',
    mark: tenant.mark !== false,
    logo: tenant.logoUrl || tokens['brand.mark'],
    favicon: tenant.faviconUrl || tokens['brand.favicon'],
    siteTitle: tenant.siteTitle || '',
    footerSlogan: tenant.footerSlogan || '',
    copyright: tenant.copyright || '',
    customFields: Array.isArray(tenant.customFields) ? tenant.customFields : [],
    tokens,
    overridable: OVERRIDABLE,
  };
}
