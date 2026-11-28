import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_SAYING,
  MAX_SAYING_LENGTH,
  fetchSaying,
  normalizeSaying,
  resetSayingCacheForTest,
  splitSaying,
} from './saying';

describe('normalizeSaying', () => {
  it('去掉首尾引号与包裹符号', () => {
    expect(normalizeSaying('「落子有声。」')).toBe('落子有声。');
    expect(normalizeSaying('  “心静无界”  ')).toBe('心静无界');
  });

  it('把换行与连续空白压成单个空格', () => {
    expect(normalizeSaying('第一句\n第二句')).toBe('第一句 第二句');
    expect(normalizeSaying('甲  乙\t丙')).toBe('甲 乙 丙');
  });

  it('超长按字符截断并补省略号', () => {
    const long = '一'.repeat(MAX_SAYING_LENGTH + 10);
    const result = normalizeSaying(long);
    expect(result).not.toBeNull();
    // 截断后长度 = 上限 + 省略号
    expect(Array.from(result as string).length).toBe(MAX_SAYING_LENGTH + 1);
    expect((result as string).endsWith('…')).toBe(true);
  });

  it('长度正好等于上限时不截断', () => {
    const exact = '字'.repeat(MAX_SAYING_LENGTH);
    expect(normalizeSaying(exact)).toBe(exact);
  });

  it('非法输入返回 null', () => {
    expect(normalizeSaying(undefined)).toBeNull();
    expect(normalizeSaying(null)).toBeNull();
    expect(normalizeSaying(42)).toBeNull();
    expect(normalizeSaying('')).toBeNull();
    expect(normalizeSaying('   ')).toBeNull();
    expect(normalizeSaying('""')).toBeNull();
  });
});

describe('splitSaying', () => {
  it('优先在句中标点处断成两行', () => {
    const { lead, accent } = splitSaying('落子有声，心静无界');
    expect(lead).toBe('落子有声，');
    expect(accent).toBe('心静无界');
  });

  it('找不到合适断点时整句一行', () => {
    const { lead, accent } = splitSaying('今日风起');
    expect(lead).toBe('今日风起');
    expect(accent).toBeNull();
  });

  it('断点太靠边时不断开，避免切出孤零零的半行', () => {
    // 逗号在第一个字之后，两侧都留不够字
    const { accent } = splitSaying('一，二三四五六七八');
    expect(accent).toBeNull();
  });

  it('句读留在上一行末尾（中文排版习惯）', () => {
    const { lead } = splitSaying('上善若水，水善利万物');
    expect(lead.endsWith('，')).toBe(true);
  });

  it('切出来的两行拼回去等于原句（标点归上行）', () => {
    const text = '山不辞土，故能成其高';
    const { lead, accent } = splitSaying(text);
    expect(`${lead}${accent ?? ''}`).toBe(text);
  });

  it('句末标点在结尾时不断开（符号后没字了，切不出第二行）', () => {
    const text = '每一个人都有让梦想成真的能力！';
    const { lead, accent } = splitSaying(text);
    expect(accent).toBeNull();
    expect(lead).toBe(text);
  });

  it('句中带感叹号时可以在它后面断开', () => {
    const text = '别放弃！前面还有很长一段路';
    const { lead, accent } = splitSaying(text);
    expect(accent).not.toBeNull();
    expect(`${lead}${accent ?? ''}`).toBe(text);
    expect(lead.endsWith('！')).toBe(true);
  });
});

describe('fetchSaying', () => {
  beforeEach(() => {
    resetSayingCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSayingCacheForTest();
  });

  it('成功时返回整理后的文案', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ text: '落子有声，心静无界。' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    await expect(fetchSaying()).resolves.toBe('落子有声，心静无界。');
  });

  it('HTTP 失败时返回 null（调用方回退兜底）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    await expect(fetchSaying()).resolves.toBeNull();
  });

  it('网络异常时返回 null 而不抛出', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    await expect(fetchSaying()).resolves.toBeNull();
  });

  it('返回体缺 text 字段时返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ quote: '错的字段' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    await expect(fetchSaying()).resolves.toBeNull();
  });

  it('失败后不再重复请求（避免断网时刷屏）', async () => {
    const spy = vi.fn(async () => new Response('nope', { status: 500 }));
    vi.stubGlobal('fetch', spy);
    await fetchSaying();
    await fetchSaying();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('成功后复用缓存', async () => {
    const spy = vi.fn(async () => new Response(
      JSON.stringify({ text: '一蓑烟雨任平生' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', spy);
    await fetchSaying();
    await fetchSaying();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('兜底文案就是原来那句', () => {
    expect(FALLBACK_SAYING).toBe('方寸之间，自有天地。');
  });

  it('成功路径的解析耗时较长时仍算成功（不被网络超时误伤）', async () => {
    // 复现真实场景：首页 3D 占满主线程，json() 要两秒才回得来，
    // 但响应头早就到了——这种情况必须算成功，不能回退兜底。
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => new Promise((resolve) => setTimeout(() => resolve({ text: '主线程很堵也能拿到' }), 1200)),
    })));
    await expect(fetchSaying()).resolves.toBe('主线程很堵也能拿到');
  }, 10000);
});
