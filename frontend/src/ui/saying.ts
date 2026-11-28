/**
 * 首页随机一言。
 *
 * ## 为什么单独成模块
 *
 * 首页大标题从写死的「方寸之间，自有天地。」换成随机一言后，有三件事必须
 * 各自兜住，混在 `main.ts` 里很难测：
 *
 * 1. **断网 / 接口挂了**：这是单机对弈项目，历来不依赖外网。一言是锦上添花，
 *    拉不到就必须安静地退回原来那句，绝不能让首页空着或报错。
 * 2. **长度不可控**：接口没有长度过滤参数（实测 `maxLength` / `type` / `category`
 *    都被忽略），实测 30 次采样最短 7 字、最长 54 字。那一行是
 *    `clamp(38px, 4.1vw, 62px)` 的宋体大标题，桌面单行只放得下七八个字，
 *    长句会把整块文案挤高、手机端更会撑出一屏滚动。所以超长一律截断加省略号。
 * 3. **4 QPS 限流 + 每次刷新都打一次很浪费**：结果按页面生命周期缓存在内存里。
 *
 * 刻意不落 localStorage / sessionStorage：一言是「这一屏的灵光」，
 * 每次打开页面换一句才有意思，存下来反而会让用户天天看到同一句。
 */

/** 接口地址。文档：https://uapis.cn/docs/api-reference/get-saying */
const SAYING_ENDPOINT = 'https://uapis.cn/api/v1/saying';

/** 拉不到时用的兜底：就是原来那句，保证首页永远是「那个样子」。 */
export const FALLBACK_SAYING = '方寸之间，自有天地。';

/**
 * 兜底文案的分行形式。
 *
 * 首页标题原本是两行、第二行带强调色的构图，兜底时必须原样还原，
 * 否则断网的用户会看到一个和以前长得不一样的首页。
 */

/** 标题最多显示多少字，超出截断。桌面大字号下约两三行，手机端不会撑破一屏。 */
export const MAX_SAYING_LENGTH = 22;

/** 超过这个长度就降一号字重排，免得断行断得难看。 */
export const LONG_SAYING_THRESHOLD = 14;

/**
 * 网络阶段超时。接口正常时几十毫秒，这个值只是防「连不上还一直挂着」。
 *
 * 刻意只在**拿到响应头**之前生效：首页同时在跑 3D 渲染循环，主线程经常被
 * 占满，`response.json()` 这种微任务会被排到很后面（实测响应头 0.6 秒就回来，
 * 但解析完成要到 2.3~3.1 秒）。如果超时一路罩到 JSON 解析，就会把明明成功的
 * 请求误判成失败、白白回退成兜底文案。
 */
const FETCH_TIMEOUT_MS = 4000;

/** 解析阶段的独立预算。主线程再堵，也不该为了等一句话无限拖住。 */
const PARSE_TIMEOUT_MS = 6000;

/** 换行断点的候选标点，按「更像一句话中间的停顿」排序。 */
const BREAK_MARKS = ['，', ',', '。', '；', ';', '：', ':', '、', '—', '—'];

/**
 * 句末标点：断在这种标点后面时，标点留在上一行更像中文排版；
 * 断在句号后其实等于「一句话说完了」，下一行自然换气，观感也没问题。
 */
const HARD_STOPS = ['。', '！', '!', '？', '?', '…'];

/** 已取到的一言；undefined 表示还没取过，null 表示取失败过（不再重试）。 */
let cached: string | null | undefined;
/** 正在进行的请求，避免并发时打两次（首页在 render() 里会被反复调用）。 */
let pending: Promise<string | null> | null = null;

/**
 * 把原始文本整理成「适合当大标题」的一句话。
 *
 * - 去掉首尾空白、包裹的引号与列表符号；
 * - 把换行/连续空白压成单个空格（原标题是单行，换行会破坏排版）；
 * - 超长截断并补省略号。
 *
 * @returns 整理后的文案；空内容返回 null，交给调用方兜底。
 */
export function normalizeSaying(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s"'“”‘’「」『』·•]+/, '')
    .replace(/[\s"'“”‘’「」『』]+$/, '')
    .trim();
  if (!text) return null;
  // 按字符（而非 UTF-16 码元）截断，避免把生僻字的代理对劈成半个。
  const chars = Array.from(text);
  if (chars.length > MAX_SAYING_LENGTH) {
    text = `${chars.slice(0, MAX_SAYING_LENGTH).join('')}…`;
  }
  return text;
}

/**
 * 把一句话切成「一行正题 + 一行强调」。
 *
 * 首页标题原本是「方寸之间，／自有天地。」——第二行用 `em` 换了个偏浅的绿，
 * 这是这块版面的视觉支点。随机一言如果全糊成一行上屏，构图会比原来塌。
 * 所以在句中找个标点断开，尽量还原那个两行节奏；找不到合适的断点就整句一行。
 *
 * @returns `accent` 为 null 表示没有合适的断点，按单行渲染。
 */
export function splitSaying(text: string): { lead: string; accent: string | null } {
  const chars = Array.from(text);
  if (chars.length < 6) return { lead: text, accent: null };

  const middle = chars.length / 2;
  const minSide = 3;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    // noUncheckedIndexedAccess 下下标访问可能为 undefined，跳过即可。
    if (char === undefined) continue;
    // 句末标点也允许断：否则「……能力！」这种只有感叹号结尾的句子
    // 永远找不到断点，只能整句压成一行。
    if (!BREAK_MARKS.includes(char) && !HARD_STOPS.includes(char)) continue;
    // 断点两侧都得留够字，否则会切出「好。」这种孤零零的半行。
    if (i + 1 < minSide || chars.length - (i + 1) < minSide) continue;
    const distance = Math.abs(i + 1 - middle);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }

  if (bestIndex < 0) return { lead: text, accent: null };

  // 句读留在上一行末尾更像中文排版；拖到下一行会显得下一行突兀地以标点开头。
  const lead = chars.slice(0, bestIndex + 1).join('');
  const accent = chars.slice(bestIndex + 1).join('').trim();
  if (!accent) return { lead: text, accent: null };
  return { lead, accent };
}

/**
 * 取一句一言。
 *
 * 失败一律返回 `null`（不抛异常），调用方据此保留兜底文案。
 * 失败结果会被记住，同一页面生命周期内不再反复重试——首页会重绘很多次，
 * 断网时每次都发起请求既拖慢渲染又刷屏控制台。
 */
export async function fetchSaying(signal?: AbortSignal): Promise<string | null> {
  if (cached !== undefined) return cached;
  if (pending) return pending;

  const controller = new AbortController();
  // 网络阶段预算：只在拿到响应头之前生效，之后立刻撤掉。
  const fetchTimer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  // 外部取消（例如组件销毁）要能传导进来。
  signal?.addEventListener('abort', () => controller.abort(), { once: true });

  pending = (async () => {
    let parseTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await fetch(SAYING_ENDPOINT, {
        signal: controller.signal,
        // 不带 cookie，也不要协商缓存的旧值。
        credentials: 'omit',
        cache: 'no-store',
      });
      // 响应头到手，网络阶段结束：解析慢是主线程拥堵，不是网络问题，
      // 换成更宽松的解析预算，别把成功的请求误判成失败。
      clearTimeout(fetchTimer);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      // 解析阶段单独限时，避免主线程长期拥堵时这一句无限挂着。
      const parseGuard = new Promise<never>((_, reject) => {
        parseTimer = setTimeout(() => reject(new Error('parse timeout')), PARSE_TIMEOUT_MS);
      });
      const payload: unknown = await Promise.race([response.json(), parseGuard]);

      const text = normalizeSaying(
        typeof payload === 'object' && payload !== null && 'text' in payload
          ? (payload as { text?: unknown }).text
          : null,
      );
      cached = text;
      return text;
    } catch {
      // 断网、超时、跨域被拦、JSON 解析失败……统统安静兜底。
      cached = null;
      return null;
    } finally {
      clearTimeout(fetchTimer);
      if (parseTimer !== undefined) clearTimeout(parseTimer);
      pending = null;
    }
  })();

  return pending;
}

/** 仅供测试：清掉缓存与在途请求。 */
export function resetSayingCacheForTest(): void {
  cached = undefined;
  pending = null;
}
