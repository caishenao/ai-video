import { ref, watch } from 'vue';

/** 明/暗主题管理：持久化到 localStorage，切换 html.light/dark 类 */
export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'wb-theme';
const theme = ref<Theme>((localStorage.getItem(STORAGE_KEY) as Theme) || 'dark');

function apply(t: Theme): void {
  const el = document.documentElement;
  el.classList.toggle('light', t === 'light');
  el.classList.toggle('dark', t === 'dark');
  el.dataset['theme'] = t;
}

export function useTheme() {
  apply(theme.value);
  watch(theme, (t) => {
    localStorage.setItem(STORAGE_KEY, t);
    apply(t);
  });
  const toggle = () => {
    theme.value = theme.value === 'dark' ? 'light' : 'dark';
  };
  return { theme, toggle };
}

/** 应用启动时立即应用持久化主题（避免闪烁） */
export function initTheme(): void {
  apply(theme.value);
}
