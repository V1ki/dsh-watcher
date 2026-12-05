(() => {
  type ReactElement = unknown;
  type SetState<T> = (value: T | ((prev: T) => T)) => void;

  interface ReactLike {
    Fragment: unknown;
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): ReactElement;
    useState<T>(initial: T | (() => T)): [T, SetState<T>];
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
    useRef<T>(initial: T): { current: T };
  }

  interface ChangeEvent {
    target: { value: string; checked?: boolean; files?: FileList | null };
  }

  interface KeyEvent {
    key: string;
    preventDefault(): void;
  }

  interface DropLikeEvent {
    preventDefault(): void;
    stopPropagation(): void;
    dataTransfer?: { files?: FileList | null } | null;
  }

  interface ClickEvent {
    target: unknown;
    currentTarget: unknown;
    stopPropagation(): void;
  }

  interface StickerDecisionFields {
    text?: string | string[];
    sticker?: { index: number };
    stickerId?: string;
  }

  interface NativeRunData {
    id: string;
    session_id: string;
    status: string;
    detail?: string;
    decision?: {
      action?: string;
      reason?: string;
      text?: string | string[];
      sticker?: { index: number };
      stickerId?: string;
    } | null;
  }

  interface NativeConversation {
    session_id: string;
    title: string;
    latest?: { status?: string } | null;
  }

  interface PersonaItem {
    id: string;
    name: string;
    kind: 'double' | 'original' | 'fiction';
    definition: string;
    work: string;
    character: string;
    learning: boolean;
    style: string;
    revision: number;
    memoryCount: number;
  }

  interface PersonasResponse {
    activeId?: string;
    revision: number;
    personas: PersonaItem[];
    sample: {
      available: boolean;
      count?: number;
      source?: string;
      createdAt?: number | string;
    };
  }

  interface AutomationRule {
    kind: string;
    sourceId: string;
    title: string;
    search: string;
    wechatId: string;
    testPrefix?: string;
    personaId?: string;
    participationMode?: 'buddy' | 'quiet' | 'active';
    interestTopics?: string[];
    instructions?: string;
  }

  interface AutomationPolicy {
    enabled: boolean;
    mode: string;
    allChats: boolean;
    moments: string;
    momentsNotBefore: number;
    provider: string;
    model: string;
    adminIds?: string[];
    controllerId: string;
    ownId: string;
    instructions: string;
    maxAgeSeconds: number;
    debounceMs?: number;
    debounceMaxMessages?: number;
    rules: AutomationRule[];
  }

  interface ApprovalItem {
    code: string;
    tool: string;
    status: string;
    notice_status: string;
    detail?: string;
    args: string;
    task_eligible?: boolean | number;
  }

  interface AutomationJob {
    id: number;
    event_seq: number;
    status: string;
    detail?: string;
    rule: { title: string };
    event: {
      kind: string;
      local_type: number;
      text: string;
      personaName?: string;
      dshSessionId?: string;
      dshRunId?: string;
      image?: { status?: string };
      article?: { status?: string; chars?: number };
    };
    decision?: {
      action?: string;
      text?: string | string[];
      image?: string;
      sticker?: { index: number };
      stickerId?: string;
    } | null;
  }

  interface AutomationResponse {
    policy: AutomationPolicy;
    revision: number;
    ownIdSuggestion?: string;
    providers?: Array<{ id: string; name?: string }>;
    targets: Array<{ id: string; title: string }>;
    approvals?: ApprovalItem[];
    jobs?: AutomationJob[];
    status: {
      enabled: boolean;
      active: boolean;
      momentsWaiting?: boolean;
      momentsNotBefore?: number;
    };
  }

  interface ArticlePreviewResult {
    event: {
      article: {
        chars: number;
        snapshot?: boolean;
        fetched_at: number;
      };
    };
    run?: NativeRunData;
    decision?: { text?: string | string[] };
  }

  interface StatusResponse {
    healthy: boolean;
    connected: boolean;
    retained: number;
    retainPerStream: number;
    lastSuccess?: string | null;
    lastError?: string | null;
  }

  interface FeedEvent {
    seq: number;
    kind: 'text' | 'sns' | 'media';
    ts?: number;
    session_name?: string;
    user_name?: string;
    session?: string;
    sender?: string;
    text?: string;
    type?: string;
    local_type?: number;
  }

  type StickerSource = 'harvest' | 'search' | 'manual';

  interface StickerItem {
    id: string;
    caption: string;
    tags: string[];
    animated: boolean;
    width: number;
    height: number;
    bytes: number;
    source: StickerSource;
    useCount: number;
    lastUsedAt: number | null;
    createdAt: number;
    updatedAt: number;
    imageUrl: string;
  }

  interface StickerStats {
    totalCount: number;
    totalBytes: number;
    animatedCount: number;
    bySource: {
      harvest: number;
      search: number;
      manual: number;
    };
  }

  interface StickerListResponse {
    items: StickerItem[];
    stats: StickerStats;
    total: number;
    hasMore: boolean;
  }

  interface StickerPatchResponse {
    ok: boolean;
    item: StickerItem;
  }

  interface StickerDeleteResponse {
    ok: boolean;
    id: string;
  }

  interface StickerImportResponse {
    ok: boolean;
    added: boolean;
    duplicate: boolean;
    skipped?: string;
    item?: StickerItem;
    error?: string;
  }

  interface StickerAutoTagResponse {
    ok: boolean;
    item: StickerItem;
    generated: {
      caption: string;
      tags: string[];
    };
  }

  interface StickerAutoTagMissingResponse {
    ok: boolean;
    tagged: number;
    failed: number;
    skipped: number;
    items: StickerItem[];
  }

  interface SelectedImportFile {
    dataBase64: string;
    previewUrl: string;
    filename: string;
    mime: string;
    size: number;
  }

  interface PluginContext {
    uiWorkspace: {
      openSession(id: string): void;
    };
    slots: {
      inject(name: string, fn: () => unknown): void;
      register(slot: Record<string, unknown>, render: unknown): unknown;
    };
  }

  interface ModuleLoaderWindow {
    __ModuleLoader__: {
      load(entry: {
        id: string;
        factory: (require: (id: string) => ReactLike) => {
          inject: string[];
          apply: (ctx: PluginContext) => void;
        };
      }): void;
    };
  }

  (window as unknown as ModuleLoaderWindow).__ModuleLoader__.load({
    id: '@local/dsh-connector-wxarc',
    factory: (require) => {
      const React = require('react');
      const { useEffect, useState, useRef } = React;
      const h = React.createElement;
      const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
      const replyText = (value: string | string[] | undefined): string =>
        Array.isArray(value) ? value.map((text, i) => `${i + 1}. ${text}`).join('\n\n') : (value ?? '');
      const formatStickerDecision = (decision: StickerDecisionFields): string => {
        const fallback = replyText(decision.text).trim();
        const suffix = fallback ? `（文字备用：${fallback}）` : '';
        if (decision.stickerId) {
          return `表情库：${decision.stickerId}${suffix}`;
        }
        if (typeof decision.sticker?.index === 'number') {
          return `表情搜图：候选 ${decision.sticker.index}${suffix}`;
        }
        return `表情库${suffix}`;
      };
      const formatBytes = (bytes: number): string => {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
        if (bytes < 1024) return `${Math.round(bytes)} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
      };
      const parseTagsInput = (raw: string): string[] => {
        const parts = raw
          .split(/[\s,，、;；]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        return Array.from(new Set(parts));
      };
      const PANEL = 'wxarc-listener';
      let openSession: (id: string) => void = () => {};
      const labels: Record<string, string> = { text: '微信消息', sns: '朋友圈', media: '媒体' };
      const css = `
.wxarc-personas h2{font-size:20px;margin:0 0 4px}.wxarc-persona-select{display:flex;gap:12px;align-items:end;margin:18px 0}.wxarc-persona-select label{flex:1;min-width:0}.wxarc-persona-editor{border-top:1px solid #dee6e0;padding:14px 0}.wxarc-persona-editor summary{font-size:15px;margin-bottom:10px}.wxarc-preview{margin:14px 0;padding:14px 16px;border-left:3px solid #227455;background:#f3f6f4}.wxarc-personas label{min-width:0}.wxarc-personas select{max-width:100%}@media(max-width:600px){.wxarc-persona-select{align-items:stretch;flex-direction:column}}

.wxarc-panel{height:100%;overflow:auto;background:#f3f6f4;color:#22342d;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;font-size:14px;line-height:1.6}
.wxarc-wrap{max-width:1000px;margin:auto;padding:30px 32px 60px}.wxarc-head{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:20px}.wxarc-head h1{font-size:26px;margin:0;font-weight:650;letter-spacing:-.5px}.wxarc-sub{color:#65776e;margin:4px 0 0}
.wxarc-state{background:#e2f2e9;color:#206545;border-radius:20px;padding:5px 13px;white-space:nowrap}.wxarc-state.bad{background:#fff0dc;color:#825314}.wxarc-details{margin-bottom:22px;border-left:3px solid #227455;padding:4px 14px}.wxarc-details p{margin:2px 0}.wxarc-error{color:#a12e2e}
.wxarc-bar{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}.wxarc-panel input,.wxarc-panel select,.wxarc-panel button{font:inherit;border:1px solid #cbd8d0;background:white;color:#22342d;border-radius:6px;padding:8px 12px}.wxarc-panel input{flex:1;min-width:160px}.wxarc-panel button{cursor:pointer}.wxarc-panel button:hover{background:#e8f0eb}.wxarc-panel button:disabled{opacity:.5;cursor:default}.wxarc-panel :focus-visible{outline:2px solid #227455;outline-offset:3px}
.wxarc-feed{background:white;border:1px solid #dee6e0;border-radius:10px;overflow:hidden}.wxarc-row{display:grid;grid-template-columns:130px minmax(0,1fr);gap:18px;padding:20px 22px;border-bottom:1px solid #e8eeea}.wxarc-row:last-child{border-bottom:0}.wxarc-kind{color:#227455;font-size:12px;font-weight:600}.wxarc-time{font-size:12px;color:#65776e;margin-top:4px}.wxarc-title{font-weight:600;overflow-wrap:anywhere}.wxarc-text{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0;max-width:76ch}.wxarc-empty{padding:44px 24px;text-align:center;color:#65776e}.wxarc-foot{display:flex;justify-content:space-between;gap:12px;align-items:center;margin-top:18px;color:#65776e;font-size:12px}.wxarc-note{font-size:12px;color:#65776e;margin-top:18px}
.wxarc-auto{background:#fff;border:1px solid #dee6e0;border-radius:10px;padding:16px 20px;margin:20px 0}.wxarc-auto .wxarc-state{white-space:normal}.wxarc-auto summary{font-size:17px;font-weight:600;cursor:pointer}.wxarc-auto-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}.wxarc-auto label{display:flex;flex-direction:column;gap:4px}.wxarc-auto textarea{font:inherit;border:1px solid #cbd8d0;border-radius:6px;padding:10px;min-height:90px;resize:vertical;width:100%;box-sizing:border-box;color:#22342d;background:white}.wxarc-auto input,.wxarc-auto select{width:100%;box-sizing:border-box}.wxarc-wide{grid-column:1/-1}.wxarc-rule{border-top:1px solid #e8eeea;margin-top:14px;padding-top:12px}.wxarc-job{border-top:1px solid #e8eeea;padding:14px 0}.wxarc-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:16px}.wxarc-auto small{color:#65776e}.wxarc-actions .wxarc-save{background:#227455;color:white;border-color:#227455}
@media(max-width:600px){.wxarc-wrap{padding:20px 16px}.wxarc-head{align-items:flex-start}.wxarc-row{grid-template-columns:1fr;gap:5px;padding:16px}.wxarc-meta{display:flex;gap:12px;align-items:center}.wxarc-time{margin:0}.wxarc-foot{align-items:flex-start}}
@media(max-width:600px){.wxarc-auto-grid{grid-template-columns:1fr}.wxarc-auto{padding:14px}.wxarc-wide{grid-column:auto}}
.wxarc-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px;padding-bottom:14px;border-bottom:1px solid #dee6e0}
.wxarc-tab{border:1px solid #cbd8d0;background:white;color:#22342d;border-radius:8px;padding:8px 16px;font-weight:500;cursor:pointer}
.wxarc-tab:hover{background:#e8f0eb}
.wxarc-tab.active{background:#227455;border-color:#227455;color:white;font-weight:600}
.wxarc-tab.active:hover{background:#1c6247}
.wxarc-sticker-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:0 0 16px}
.wxarc-stat-card{background:white;border:1px solid #dee6e0;border-radius:10px;padding:14px 16px}
.wxarc-stat-label{font-size:12px;color:#65776e}
.wxarc-stat-value{font-size:20px;font-weight:650;color:#22342d;margin-top:2px;line-height:1.3}
.wxarc-stat-sub{font-size:12px;color:#65776e;margin-top:4px;overflow-wrap:anywhere}
.wxarc-sticker-toolbar{background:white;border:1px solid #dee6e0;border-radius:10px;padding:14px 16px;margin:0 0 16px;display:flex;flex-direction:column;gap:12px}
.wxarc-sticker-search{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.wxarc-sticker-search input{flex:1;min-width:180px}
.wxarc-sticker-filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between}
.wxarc-pill-group{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.wxarc-filter-pill{border:1px solid #cbd8d0;background:white;color:#22342d;border-radius:16px;padding:5px 12px;font-size:13px;cursor:pointer}
.wxarc-filter-pill:hover{background:#e8f0eb}
.wxarc-filter-pill.active{background:#227455;border-color:#227455;color:white}
.wxarc-filter-pill.active:hover{background:#1c6247}
.wxarc-check-label{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:#22342d;cursor:pointer;user-select:none}
.wxarc-check-label input{flex:0 0 auto;min-width:0;width:16px;height:16px;margin:0;padding:0;accent-color:#227455}
.wxarc-active-query{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;color:#206545;background:#e2f2e9;border-radius:8px;padding:6px 12px}
.wxarc-active-query button{padding:3px 10px;font-size:12px}
.wxarc-import-box{background:white;border:1px solid #227455;border-radius:10px;padding:18px 20px;margin:0 0 16px}
.wxarc-import-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px;flex-wrap:wrap}
.wxarc-import-head h2{font-size:17px;margin:0}
.wxarc-import-modes{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.wxarc-dropzone{border:2px dashed #a9bfb3;border-radius:10px;background:#f7faf8;padding:20px 16px;text-align:center;cursor:pointer;transition:background .15s,border-color .15s}
.wxarc-dropzone:hover,.wxarc-dropzone.dragover{border-color:#227455;background:#eaf4ee}
.wxarc-dropzone input[type="file"]{display:none}
.wxarc-import-preview{display:flex;align-items:center;gap:14px;justify-content:center;flex-wrap:wrap;text-align:left}
.wxarc-import-preview img{width:84px;height:84px;object-fit:contain;background:white;border:1px solid #dee6e0;border-radius:8px;padding:4px}
.wxarc-import-fields{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}
.wxarc-import-fields label{display:flex;flex-direction:column;gap:4px;font-size:13px}
.wxarc-import-fields input{width:100%;box-sizing:border-box}
.wxarc-sticker-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(215px,1fr));gap:14px}
.wxarc-sticker-card{background:white;border:1px solid #dee6e0;border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.wxarc-sticker-thumb{position:relative;height:168px;background:#f3f6f4;display:flex;align-items:center;justify-content:center;padding:10px;border-bottom:1px solid #e8eeea}
.wxarc-sticker-thumb img{max-width:100%;max-height:100%;object-fit:contain;border-radius:4px}
.wxarc-sticker-badge{position:absolute;top:8px;font-size:11px;line-height:1.2;padding:3px 7px;border-radius:10px;background:rgba(255,255,255,.92);color:#22342d;border:1px solid #d5e0d9}
.wxarc-sticker-badge.left{left:8px}
.wxarc-sticker-badge.right{right:8px}
.wxarc-sticker-badge.anim{background:#e2f2e9;color:#206545;border-color:#b8dec8;font-weight:600}
.wxarc-sticker-body{padding:12px 14px;display:flex;flex-direction:column;gap:8px;flex:1}
.wxarc-sticker-caption{font-weight:600;font-size:14px;color:#22342d;overflow-wrap:anywhere;line-height:1.4}
.wxarc-sticker-caption.muted{color:#65776e;font-weight:400}
.wxarc-sticker-tags{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.wxarc-tag-pill{padding:2px 8px;border-radius:12px;font-size:12px;line-height:1.4;border:1px solid #d2e0d7;background:#f3f8f5;color:#206545;cursor:pointer}
.wxarc-tag-pill:hover{background:#e2f2e9;border-color:#227455}
.wxarc-tag-pill.active{background:#227455;border-color:#227455;color:white}
.wxarc-sticker-meta{font-size:12px;color:#65776e;margin-top:auto;padding-top:4px;display:flex;flex-wrap:wrap;gap:4px 10px}
.wxarc-sticker-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:8px;border-top:1px solid #eef3f0}
.wxarc-sticker-actions button{padding:5px 10px;font-size:13px}
.wxarc-panel button.wxarc-primary{background:#227455;border-color:#227455;color:white}
.wxarc-panel button.wxarc-primary:hover{background:#1c6247}
.wxarc-panel button.wxarc-danger{color:#a12e2e;border-color:#e8c4c4;background:white}
.wxarc-panel button.wxarc-danger:hover{background:#fdf0f0}
.wxarc-panel button.wxarc-danger-solid{background:#a12e2e;border-color:#a12e2e;color:white}
.wxarc-panel button.wxarc-danger-solid:hover{background:#852424}
.wxarc-notice-ok{background:#e2f2e9;color:#206545;border:1px solid #c2e1cf;border-radius:8px;padding:8px 12px;margin:10px 0}
.wxarc-notice-warn{background:#fff0dc;color:#825314;border:1px solid #eed2aa;border-radius:8px;padding:8px 12px;margin:10px 0}
.wxarc-notice-err{background:#fdecec;color:#a12e2e;border:1px solid #efc5c5;border-radius:8px;padding:8px 12px;margin:10px 0}
.wxarc-modal-backdrop{position:fixed;inset:0;background:rgba(20,34,28,.45);display:flex;align-items:center;justify-content:center;padding:20px;z-index:1000}
.wxarc-modal{background:white;border:1px solid #dee6e0;border-radius:12px;width:100%;max-width:520px;max-height:90vh;overflow:auto;padding:20px 22px;box-shadow:0 16px 40px rgba(0,0,0,.18)}
.wxarc-modal-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px}
.wxarc-modal-head h2{margin:0;font-size:18px}
.wxarc-modal-preview{display:flex;gap:14px;align-items:center;background:#f3f6f4;border-radius:8px;padding:12px;margin-bottom:14px}
.wxarc-modal-preview img{width:88px;height:88px;object-fit:contain;background:white;border-radius:6px;border:1px solid #dee6e0;padding:4px;flex:0 0 auto}
.wxarc-modal-field{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.wxarc-modal-field input{width:100%;box-sizing:border-box}
.wxarc-chip-list{display:flex;flex-wrap:wrap;gap:6px;min-height:28px;align-items:center}
.wxarc-chip{display:inline-flex;align-items:center;gap:4px;background:#e2f2e9;color:#206545;border-radius:12px;padding:3px 8px;font-size:12px}
.wxarc-chip button{border:0;background:transparent;color:#206545;padding:0 2px;font-size:14px;line-height:1;cursor:pointer}
.wxarc-chip button:hover{background:transparent;color:#a12e2e}
.wxarc-tag-adder{display:flex;gap:8px;align-items:center}
.wxarc-tag-adder input{flex:1;min-width:0}
@media(max-width:760px){.wxarc-sticker-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.wxarc-import-fields{grid-template-columns:1fr}}
`;

      async function requestJson<T>(
        path: string,
        method: string,
        body?: unknown,
      ): Promise<T> {
        const init: RequestInit = {
          method,
          credentials: 'same-origin',
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        };
        const r = await fetch(path, init);
        const text = await r.text();
        let parsed: Record<string, unknown> = {};
        if (text) {
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            if (!r.ok) throw new Error(`请求失败（${r.status}）`);
          }
        }
        if (!r.ok) {
          const base =
            typeof parsed.error === 'string' && parsed.error
              ? parsed.error
              : `操作失败（${r.status}）`;
          const skipped =
            typeof parsed.skipped === 'string' && parsed.skipped ? `（${parsed.skipped}）` : '';
          throw new Error(`${base}${skipped}`);
        }
        return parsed as T;
      }

      async function api<T>(path: string, signal?: AbortSignal): Promise<T> {
        const r = await fetch(path, { signal, credentials: 'same-origin' });
        if (!r.ok) throw new Error(`监听面板请求失败（${r.status}）`);
        return (await r.json()) as T;
      }

      const jobNames: Record<string, string> = {
        expired: '已过补发时限',
        retry_wait: '等待核对后补发',
        partial: '部分已发送，其余停止',
        batched: '已合并，不单独回复',
        superseded: '已收到补充，旧回复未发送',
        agent_running: 'DSH 正在执行',
        agent_waiting: '等待 DSH 审批或答复',
        manual: '已在 DSH 接管',
        queued: '等待 AI',
        processing: 'AI 处理中',
        draft: '回复草稿',
        preparing: '正在操作微信',
        sending: '正在发送',
        sent: '已发送并核对',
        uncertain: '结果待核实',
        ignored: '无需回复',
        failed: '处理未完成',
        cancelled: '已取消',
        blocked: '处理受阻',
      };

      function NativeRun({ initial }: { initial: NativeRunData }): ReactElement {
        const [run, setRun] = useState<NativeRunData>(initial);
        const [error, setError] = useState('');
        useEffect(() => {
          const abort = new AbortController();
          let timer: number | undefined;
          const poll = async (): Promise<void> => {
            try {
              const d = await api<{ run: NativeRunData }>(
                `/wxarc/agent/runs/${initial.id}`,
                abort.signal,
              );
              if (!abort.signal.aborted) {
                setRun(d.run);
                if (['running', 'waiting', 'admitting'].includes(d.run.status)) {
                  timer = setTimeout(poll, 2000);
                }
              }
            } catch (e) {
              if (!abort.signal.aborted) setError(errMessage(e));
            }
          };
          poll();
          return () => {
            abort.abort();
            clearTimeout(timer);
          };
        }, [initial.id]);
        const runLabels: Record<string, string> = {
          admitting: '正在交给 DSH',
          running: 'DSH 正在执行',
          waiting: '请在 DSH 审批或答复',
          ready: '已完成，未发送微信',
          failed: '任务未完成',
          manual: '已手动接管',
          interrupted: '任务中断',
          cancelled: '任务已取消',
        };
        return h(
          'div',
          { className: 'wxarc-preview', role: 'status' },
          h('strong', null, runLabels[run.status] || run.status),
          h('p', null, error || run.detail),
          run.decision &&
            h(
              'p',
              { className: 'wxarc-text' },
              run.decision.action === 'ignore'
                ? run.decision.reason
                : run.decision.action === 'sticker'
                  ? formatStickerDecision(run.decision)
                  : replyText(run.decision.text),
            ),
          h('button', { onClick: () => openSession(run.session_id) }, '打开 DSH 会话'),
        );
      }

      function NativeSessions(): ReactElement {
        const [data, setData] = useState<NativeConversation[]>([]);
        const [error, setError] = useState('');
        useEffect(() => {
          const abort = new AbortController();
          let timer: number | undefined;
          const poll = async (): Promise<void> => {
            try {
              const d = await api<{ conversations: NativeConversation[] }>(
                '/wxarc/agent',
                abort.signal,
              );
              if (!abort.signal.aborted) {
                setData(d.conversations);
                setError('');
              }
            } catch (e) {
              if (!abort.signal.aborted) setError(errMessage(e));
            }
            if (!abort.signal.aborted) timer = setTimeout(poll, 3000);
          };
          poll();
          return () => {
            abort.abort();
            clearTimeout(timer);
          };
        }, []);
        return h(
          'section',
          { className: 'wxarc-auto', 'aria-label': 'DSH 工作会话' },
          h('h2', null, 'DSH 工作会话'),
          h(
            'p',
            { className: 'wxarc-sub' },
            '微信任务按聊天和人物显示在 DSH 侧边栏。打开会话可查看工具执行、处理审批，或直接输入内容接管；接管后本次结果不会自动发回微信。',
          ),
          error && h('p', { className: 'wxarc-error' }, error),
          data.length
            ? h(
                'div',
                { className: 'wxarc-actions' },
                ...data.map((r) =>
                  h(
                    'button',
                    { key: r.session_id, onClick: () => openSession(r.session_id) },
                    r.title +
                      (r.latest?.status === 'waiting'
                        ? ' · 等待审批或答复'
                        : ['running', 'admitting'].includes(r.latest?.status ?? '')
                          ? ' · 正在执行'
                          : ''),
                  ),
                ),
              )
            : h('p', null, '收到新消息或开始试聊后，会话会显示在这里。'),
        );
      }

      const personaKinds: Record<'double' | 'original' | 'fiction', string> = {
        double: '我的分身',
        original: '原创人物',
        fiction: '作品角色',
      };

      function PersonaPanel(): ReactElement {
        const [data, setData] = useState<PersonasResponse | null>(null);
        const [selected, setSelected] = useState('');
        const [error, setError] = useState('');
        const [notice, setNotice] = useState('');
        const [busy, setBusy] = useState(false);

        const load = async (id?: string): Promise<PersonasResponse> => {
          const d = await api<PersonasResponse>('/wxarc/personas');
          setData(d);
          const pick = id || d.activeId || d.personas[0]?.id || '';
          setSelected(pick);
          return d;
        };
        useEffect(() => {
          load().catch((e) => setError(errMessage(e)));
        }, []);

        const write = async <T = Record<string, unknown>>(
          path: string,
          method: string,
          input?: unknown,
        ): Promise<T> => {
          const r = await fetch(path, {
            method,
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            ...(input ? { body: JSON.stringify(input) } : {}),
          });
          const d = (await r.json()) as { error?: string } & T;
          if (!r.ok) throw new Error(d.error || '操作失败');
          return d;
        };

        const run = async (fn: () => Promise<void>): Promise<void> => {
          setBusy(true);
          setError('');
          setNotice('');
          try {
            await fn();
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setBusy(false);
          }
        };

        const changed = (): void => {
          window.dispatchEvent(new Event('wxarc-persona-changed'));
        };

        const openWatcherWardrobe = (): void => {
          const w = window as unknown as { __dshWatcherPendingTab?: string };
          w.__dshWatcherPendingTab = 'personas';
          window.dispatchEvent(new CustomEvent('dsh-watcher:open-tab', { detail: 'personas' }));
          const buttons = Array.from(document.querySelectorAll('button,[role="button"],a'));
          const findByLabel = (target: string): Element | undefined =>
            buttons.find((el) => {
              const label =
                el.getAttribute('aria-label') ||
                el.getAttribute('title') ||
                el.textContent ||
                '';
              return label.trim() === target;
            });
          const targetBtn =
            findByLabel('性格衣柜') || findByLabel('Hub 总控台') || findByLabel('Watcher');
          if (targetBtn && typeof (targetBtn as HTMLElement).click === 'function') {
            (targetBtn as HTMLElement).click();
            return;
          }
          setNotice('请点击左侧边栏「性格衣柜」统一编辑人物设定、学习风格与记忆。');
        };

        const currentPersona = data?.personas.find((p) => p.id === selected) ?? null;

        return h(
          'section',
          { className: 'wxarc-auto wxarc-personas', 'aria-label': '人物选择' },
          h('h2', null, '谁来接话'),
          h(
            'p',
            { className: 'wxarc-sub' },
            data?.activeId
              ? `正在使用：${data.personas.find((p) => p.id === data.activeId)?.name || '未知人物'}`
              : '尚未选择人物，使用下方通用回复规则。',
          ),
          error && h('p', { className: 'wxarc-error', role: 'alert' }, error),
          busy && h('p', { role: 'status' }, '正在处理，请稍候…'),
          notice && h('p', { role: 'status' }, notice),
          data &&
            h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'wxarc-persona-select' },
                h(
                  'label',
                  null,
                  '选择人物',
                  h(
                    'select',
                    {
                      'aria-label': '选择人物',
                      value: selected,
                      disabled: busy || !data.personas.length,
                      onChange: (e: ChangeEvent) => {
                        setSelected(e.target.value);
                        setNotice('');
                        setError('');
                      },
                    },
                    ...data.personas.map((p) =>
                      h(
                        'option',
                        { key: p.id, value: p.id },
                        `${p.name}${p.name === personaKinds[p.kind] ? '' : ' · ' + personaKinds[p.kind]}${p.id === data.activeId ? '（使用中）' : ''}`,
                      ),
                    ),
                  ),
                ),
                h(
                  'button',
                  {
                    disabled: busy || !currentPersona || selected === data.activeId,
                    onClick: () =>
                      run(async () => {
                        if (!currentPersona) return;
                        await write(`/wxarc/personas/${selected}/activate`, 'POST', {
                          revision: data.revision,
                          personaRevision: currentPersona.revision,
                        });
                        await load(selected);
                        changed();
                        setNotice('已切换人物，从之后的新消息开始使用；原有待发送草稿已取消。');
                      }),
                  },
                  '使用这个人物',
                ),
                h(
                  'button',
                  {
                    disabled: busy,
                    onClick: openWatcherWardrobe,
                  },
                  '去性格衣柜编辑',
                ),
                h(
                  'button',
                  {
                    disabled: busy,
                    onClick: () =>
                      run(async () => {
                        await load(selected);
                        setNotice('已同步最新性格衣柜列表。');
                      }),
                  },
                  '刷新列表',
                ),
              ),
              currentPersona &&
                h(
                  'p',
                  { className: 'wxarc-note' },
                  `${personaKinds[currentPersona.kind] || currentPersona.kind} · 记忆 ${currentPersona.memoryCount} 条 · ${currentPersona.style ? '已提炼表达风格' : '未提炼表达风格'}${currentPersona.definition ? ` · ${currentPersona.definition.slice(0, 80)}` : ''}`,
                ),
              h(
                'p',
                { className: 'wxarc-note' },
                '人物设定、历史风格学习、记忆管理与试聊统一在「性格衣柜」维护，微信端仅选择当前接话人物。',
              ),
            ),
        );
      }

      function AutomationPanel(): ReactElement {
        const [data, setData] = useState<AutomationResponse | null>(null);
        const [form, setForm] = useState<AutomationPolicy | null>(null);
        const [revision, setRevision] = useState(0);
        const [error, setError] = useState('');
        const [notice, setNotice] = useState('');
        const [busy, setBusy] = useState(false);
        const [articlePreview, setArticlePreview] = useState<ArticlePreviewResult | null>(null);
        const initialized = useRef(false);
        useEffect(() => {
          const reset = (): void => {
            initialized.current = false;
          };
          window.addEventListener('wxarc-persona-changed', reset);
          return () => window.removeEventListener('wxarc-persona-changed', reset);
        }, []);
        const [personas, setPersonas] = useState<PersonaItem[]>([]);
        useEffect(() => {
          const abort = new AbortController();
          api<PersonasResponse>('/wxarc/personas', abort.signal)
            .then((result) => setPersonas(result.personas))
            .catch(() => {});
          return () => abort.abort();
        }, []);
        const [models, setModels] = useState<Array<{ id: string; name: string }>>([]);
        useEffect(() => {
          const abort = new AbortController();
          if (form?.provider) {
            api<{ models: Array<{ id: string; name: string }> }>(
              `/wxarc/models?provider=${encodeURIComponent(form.provider)}`,
              abort.signal,
            )
              .then((d) => setModels(d.models))
              .catch(() => setModels([]));
          }
          return () => abort.abort();
        }, [form?.provider]);
        useEffect(() => {
          const abort = new AbortController();
          let timer: number | undefined;
          const load = async (): Promise<void> => {
            try {
              const d = await api<AutomationResponse>('/wxarc/automation', abort.signal);
              if (!abort.signal.aborted) {
                setData(d);
                if (!initialized.current) {
                  setForm({
                    ...d.policy,
                    controllerId:
                      (d.policy.controllerId || '').trim() ||
                      (d.policy.adminIds?.[0] || '').trim(),
                    adminIds: [],
                  });
                  setRevision(d.revision);
                  initialized.current = true;
                }
              }
            } catch (e) {
              if (!abort.signal.aborted) setError(errMessage(e));
            }
            if (!abort.signal.aborted) timer = setTimeout(load, 3000);
          };
          load();
          return () => {
            abort.abort();
            clearTimeout(timer);
          };
        }, []);

        const edit = <K extends keyof AutomationPolicy>(key: K, value: AutomationPolicy[K]): void => {
          setForm((old) => (old ? { ...old, [key]: value } : old));
          setNotice('');
        };

        const ruleEdit = <K extends keyof AutomationRule>(
          i: number,
          key: K,
          value: AutomationRule[K],
        ): void => {
          setForm((old) =>
            old
              ? { ...old, rules: old.rules.map((r, j) => (j === i ? { ...r, [key]: value } : r)) }
              : old,
          );
        };

        const write = async <T = Record<string, unknown>>(
          path: string,
          method: string,
          value: unknown,
        ): Promise<T> => {
          const response = await fetch(path, {
            method,
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(value),
          });
          const result = (await response.json()) as { error?: string } & T;
          if (!response.ok) throw new Error(result.error || '操作失败');
          return result;
        };

        const save = async (): Promise<void> => {
          if (!form) return;
          setBusy(true);
          setError('');
          try {
            const d = await write<{ revision: number; policy: AutomationPolicy }>(
              '/wxarc/automation',
              'PUT',
              {
                policy: {
                  ...form,
                  controllerId: (form.controllerId || '').trim(),
                  adminIds: [],
                },
                revision,
              },
            );
            setRevision(d.revision);
            setForm(d.policy);
            setNotice(
              d.policy.enabled ? '已开启，只处理此后新到达的消息。' : '已保存，自动处理已关闭。',
            );
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setBusy(false);
          }
        };

        const reload = async (): Promise<void> => {
          try {
            const d = await api<AutomationResponse>('/wxarc/automation');
            setData(d);
            setForm({
              ...d.policy,
              controllerId:
                (d.policy.controllerId || '').trim() || (d.policy.adminIds?.[0] || '').trim(),
              adminIds: [],
            });
            setRevision(d.revision);
            setError('');
            setNotice('已重新读取设置。');
          } catch (e) {
            setError(errMessage(e));
          }
        };

        return h(
          'details',
          { className: 'wxarc-auto' },
          h('summary', null, `AI 处理与微信回复${data?.status.enabled ? '（已开启）' : '（未开启）'}`),
          h(
            'p',
            { className: 'wxarc-sub' },
            '由 DSH Agent 在原生会话中处理任务和调用工具，完成后由 SwiftCUA 核对目标并回复微信。',
          ),
          error && h('p', { className: 'wxarc-error', role: 'alert' }, error),
          notice && h('p', { role: 'status' }, notice),
          form
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'wxarc-auto-grid' },
                  h(
                    'label',
                    null,
                    '自动处理',
                    h(
                      'select',
                      {
                        value: String(form.enabled),
                        onChange: (e: ChangeEvent) => edit('enabled', e.target.value === 'true'),
                      },
                      h('option', { value: 'false' }, '关闭'),
                      h('option', { value: 'true' }, '开启'),
                    ),
                  ),
                  h(
                    'label',
                    null,
                    '发送方式',
                    h(
                      'select',
                      {
                        value: form.mode,
                        onChange: (e: ChangeEvent) => edit('mode', e.target.value),
                      },
                      h('option', { value: 'draft' }, '先生成草稿，由我点击发送'),
                      h('option', { value: 'send' }, '自动生成并发送'),
                    ),
                  ),
                  h(
                    'label',
                    null,
                    '聊天范围',
                    h(
                      'select',
                      {
                        value: String(form.allChats),
                        onChange: (e: ChangeEvent) => edit('allChats', e.target.value === 'true'),
                      },
                      h('option', { value: 'false' }, '仅下方指定对象'),
                      h('option', { value: 'true' }, '所有私聊和群聊'),
                    ),
                  ),
                  h(
                    'label',
                    null,
                    '朋友圈',
                    h(
                      'select',
                      {
                        value: form.moments,
                        onChange: (e: ChangeEvent) => edit('moments', e.target.value),
                      },
                      h('option', { value: 'off' }, '不处理'),
                      h('option', { value: 'draft' }, '新动态生成评论草稿'),
                      h('option', { value: 'send' }, '新动态自动评论'),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'wxarc-wide' },
                    '朋友圈最早自动发布时间（本地时间，留空立即生效）',
                    h('input', {
                      type: 'datetime-local',
                      value: form.momentsNotBefore
                        ? new Date(
                            form.momentsNotBefore -
                              new Date(form.momentsNotBefore).getTimezoneOffset() * 60000,
                          )
                            .toISOString()
                            .slice(0, 16)
                        : '',
                      onChange: (e: ChangeEvent) =>
                        edit('momentsNotBefore', e.target.value ? new Date(e.target.value).getTime() : 0),
                    }),
                    h('small', null, '生效前仅生成草稿，生效后只自动处理新动态，旧草稿不批量发布。'),
                  ),
                  h(
                    'label',
                    null,
                    'DSH 模型服务',
                    h('input', {
                      'aria-label': 'DSH 模型服务',
                      list: 'wxarc-providers',
                      value: form.provider,
                      placeholder: '选择 DSH 中已配置的服务',
                      onChange: (e: ChangeEvent) => edit('provider', e.target.value),
                    }),
                    h(
                      'datalist',
                      { id: 'wxarc-providers' },
                      ...(data?.providers || []).map((p) =>
                        h('option', { key: p.id, value: p.id }, p.name || p.id),
                      ),
                    ),
                  ),
                  h(
                    'label',
                    null,
                    '模型名称',
                    h('input', {
                      'aria-label': '模型名称',
                      list: 'wxarc-models',
                      value: form.model,
                      placeholder: '选择该服务中的模型',
                      onChange: (e: ChangeEvent) => edit('model', e.target.value),
                    }),
                    h(
                      'datalist',
                      { id: 'wxarc-models' },
                      ...models.map((m) => h('option', { key: m.id, value: m.id }, m.name)),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'wxarc-wide' },
                    '唯一主人微信内部 ID（controllerId）',
                    h('input', {
                      value: form.controllerId,
                      placeholder: 'wxid_…',
                      onChange: (e: ChangeEvent) => edit('controllerId', e.target.value),
                    }),
                    h(
                      'small',
                      null,
                      '已收敛为单一主人配置：仅此微信账号私聊拥有主人总控、Router 审批与跨渠道查档权限。所有外部群聊均受限在对应群工作区。',
                    ),
                  ),
                  h(
                    'label',
                    { className: 'wxarc-wide' },
                    '本人微信内部 ID（用于跳过自己发送的消息）',
                    h('input', {
                      value: form.ownId,
                      placeholder: data?.ownIdSuggestion || '当前微信账号',
                      onChange: (e: ChangeEvent) => edit('ownId', e.target.value),
                    }),
                    data?.ownIdSuggestion &&
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => edit('ownId', data.ownIdSuggestion ?? ''),
                        },
                        '使用当前微信账号',
                      ),
                  ),
                  h(
                    'label',
                    { className: 'wxarc-wide' },
                    '身份、回复风格及业务规则',
                    h('textarea', {
                      value: form.instructions,
                      placeholder: '说明助手以什么身份回复、如何处理问题，以及哪些内容不应回复。',
                      maxLength: 6000,
                      onChange: (e: ChangeEvent) => edit('instructions', e.target.value),
                    }),
                  ),
                  h(
                    'label',
                    null,
                    '只处理最近多少秒的新消息',
                    h('input', {
                      type: 'number',
                      min: 30,
                      max: 3600,
                      value: form.maxAgeSeconds,
                      onChange: (e: ChangeEvent) => edit('maxAgeSeconds', Number(e.target.value)),
                    }),
                  ),
                  h(
                    'label',
                    null,
                    '连续安静多少秒后处理（0 关闭合并）',
                    h('input', {
                      type: 'number',
                      min: 0,
                      max: 60,
                      step: 1,
                      value: (form.debounceMs ?? 10000) / 1000,
                      onChange: (e: ChangeEvent) => edit('debounceMs', Number(e.target.value) * 1000),
                    }),
                  ),
                  h(
                    'label',
                    null,
                    '累计多少条消息立即处理',
                    h('input', {
                      type: 'number',
                      min: 1,
                      max: 24,
                      value: form.debounceMaxMessages ?? 10,
                      onChange: (e: ChangeEvent) =>
                        edit('debounceMaxMessages', Number(e.target.value)),
                    }),
                  ),
                ),
                ...form.rules.map((r, i) =>
                  h(
                    'div',
                    { className: 'wxarc-rule', key: i },
                    h(
                      'div',
                      { className: 'wxarc-auto-grid' },
                      h(
                        'label',
                        null,
                        '处理对象',
                        h(
                          'select',
                          {
                            value: r.sourceId,
                            onChange: (e: ChangeEvent) => {
                              const t = data?.targets.find((item) => item.id === e.target.value);
                              if (!t) return;
                              setForm((old) =>
                                old
                                  ? {
                                      ...old,
                                      rules: old.rules.map((x, j) =>
                                        j === i
                                          ? {
                                              ...x,
                                              sourceId: t.id,
                                              title: t.title,
                                              search: t.id === 'filehelper' ? t.title : '',
                                              wechatId: '',
                                            }
                                          : x,
                                      ),
                                    }
                                  : old,
                              );
                            },
                          },
                          ...(data?.targets || []).map((t) =>
                            h('option', { key: t.id, value: t.id }, t.title || t.id),
                          ),
                        ),
                      ),
                      h(
                        'label',
                        null,
                        '处理类型',
                        h(
                          'select',
                          {
                            value: r.kind,
                            onChange: (e: ChangeEvent) => ruleEdit(i, 'kind', e.target.value),
                          },
                          h('option', { value: 'text' }, '聊天回复'),
                          h('option', { value: 'sns' }, '朋友圈评论'),
                        ),
                      ),
                      h(
                        'label',
                        null,
                        '微信中的会话名称',
                        h('input', {
                          value: r.title,
                          onChange: (e: ChangeEvent) => ruleEdit(i, 'title', e.target.value),
                        }),
                      ),
                      h(
                        'label',
                        null,
                        '搜索联系人时使用的文字',
                        h('input', {
                          value: r.search,
                          onChange: (e: ChangeEvent) => ruleEdit(i, 'search', e.target.value),
                        }),
                      ),
                      r.kind === 'text' && h(
                        'label',
                        null,
                        '聊天性格',
                        h(
                          'select',
                          {
                            value: r.personaId ?? '',
                            onChange: (e: ChangeEvent) => ruleEdit(i, 'personaId', e.target.value || undefined),
                          },
                          h('option', { value: '' }, '沿用默认性格'),
                          ...personas.map((p) => h('option', { key: p.id, value: p.id }, p.name)),
                        ),
                      ),
                      r.sourceId.endsWith('@chatroom') && h(
                        'label',
                        null,
                        '群聊接话方式',
                        h(
                          'select',
                          {
                            value: r.participationMode ?? 'buddy',
                            onChange: (e: ChangeEvent) => ruleEdit(i, 'participationMode', e.target.value as AutomationRule['participationMode']),
                          },
                          h('option', { value: 'buddy' }, '自然接话'),
                          h('option', { value: 'quiet' }, '只在被点名或引用时回复'),
                          h('option', { value: 'active' }, '积极参与感兴趣的话题'),
                        ),
                      ),
                      r.sourceId.endsWith('@chatroom') && h(
                        'label',
                        null,
                        '群内感兴趣的话题（每行一个）',
                        h('textarea', {
                          value: (r.interestTopics ?? []).join('\n'),
                          onChange: (e: ChangeEvent) => ruleEdit(i, 'interestTopics', e.target.value.split('\n')),
                        }),
                      ),
                      r.kind === 'text' && h(
                        'label',
                        null,
                        '这段聊天的回复要求',
                        h('textarea', {
                          value: r.instructions ?? '',
                          placeholder: '留空沿用默认要求',
                          onChange: (e: ChangeEvent) => ruleEdit(i, 'instructions', e.target.value || undefined),
                        }),
                      ),
                      r.sourceId !== 'filehelper' &&
                        h(
                          'label',
                          { className: 'wxarc-wide' },
                          '收件人的微信号（发送前精确核对）',
                          h('input', {
                            value: r.wechatId,
                            onChange: (e: ChangeEvent) => ruleEdit(i, 'wechatId', e.target.value),
                          }),
                        ),
                      r.sourceId === 'filehelper' &&
                        h(
                          'label',
                          { className: 'wxarc-wide' },
                          '测试消息前缀（仅此对象允许处理自己发出的测试消息）',
                          h('input', {
                            value: r.testPrefix || '',
                            placeholder: '例如 [DSH测试]',
                            onChange: (e: ChangeEvent) => ruleEdit(i, 'testPrefix', e.target.value),
                          }),
                        ),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () =>
                          edit(
                            'rules',
                            form.rules.filter((_, j) => j !== i),
                          ),
                      },
                      '移除此对象',
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'wxarc-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: !data?.targets.length,
                      onClick: () => {
                        const t = data?.targets[0];
                        if (!t) return;
                        edit('rules', [
                          ...form.rules,
                          {
                            kind: 'text',
                            sourceId: t.id,
                            title: t.title,
                            search: t.id === 'filehelper' ? t.title : '',
                            wechatId: '',
                          },
                        ]);
                      },
                    },
                    '添加处理对象',
                  ),
                  h(
                    'button',
                    {
                      disabled: busy || !form.provider || !form.model,
                      onClick: async () => {
                        setBusy(true);
                        setError('');
                        try {
                          const result = await write<{ decision: { text?: string | string[] } }>(
                            '/wxarc/model-test',
                            'POST',
                            { provider: form.provider, model: form.model },
                          );
                          setNotice(`模型测试成功：${replyText(result.decision.text)}（未发送微信）`);
                        } catch (e) {
                          setError(errMessage(e));
                        } finally {
                          setBusy(false);
                        }
                      },
                    },
                    '测试模型',
                  ),
                  h(
                    'button',
                    { className: 'wxarc-save', disabled: busy, onClick: save },
                    busy ? '处理中…' : '保存设置',
                  ),
                  h('button', { disabled: busy, onClick: reload }, '重新读取设置'),
                ),
                h(
                  'p',
                  { className: 'wxarc-note' },
                  '自动发送需要桌面保持解锁。已有输入草稿、收件人无法唯一确认或发送结果不明时，流程会停止；不会自动重发。旧消息不会因开启功能而被批量回复。',
                ),
                data?.status.momentsWaiting &&
                  h(
                    'p',
                    { className: 'wxarc-state' },
                    `朋友圈将在 ${new Date(data.status.momentsNotBefore ?? 0).toLocaleString('zh-CN', { hour12: false })} 后自动评论新动态，此前仅生成草稿。`,
                  ),
                articlePreview &&
                  h(
                    'div',
                    { className: 'wxarc-job' },
                    h(
                      'strong',
                      null,
                      `已读正文 ${articlePreview.event.article.chars} 字符${articlePreview.event.article.snapshot ? '（使用 ' + new Date(articlePreview.event.article.fetched_at).toLocaleString('zh-CN', { hour12: false }) + ' 保存的版本，重新打开失败）' : ''}，以下为重新分析的草稿，未发送`,
                    ),
                    articlePreview.run
                      ? h(NativeRun, { key: articlePreview.run.id, initial: articlePreview.run })
                      : h('p', { className: 'wxarc-text' }, replyText(articlePreview.decision?.text)),
                  ),
                (data?.approvals || []).length > 0 &&
                  h(
                    'div',
                    null,
                    h('h3', null, '操作确认'),
                    ...(data?.approvals || []).map((a) =>
                      h(
                        'div',
                        { key: a.code, className: 'wxarc-job' },
                        h(
                          'p',
                          null,
                          `${a.tool} · ${a.status === 'pending' ? '等待确认' : a.status === 'allowed-task' ? '已批准本轮任务' : a.status === 'allowed-once' ? '已允许一次' : a.status === 'rejected' ? '已拒绝' : '已结束'} · ${a.notice_status === 'sent' ? '已通知本人微信' : a.detail || a.notice_status}`,
                        ),
                        h('p', { className: 'wxarc-text' }, a.args),
                        a.status === 'pending' &&
                          h(
                            'div',
                            { className: 'wxarc-actions' },
                            ...['allowed-once', ...(a.task_eligible ? ['allowed-task'] : []), 'rejected'].map(
                              (outcome) =>
                                h(
                                  'button',
                                  {
                                    key: outcome,
                                    disabled: busy,
                                    onClick: async () => {
                                      setBusy(true);
                                      setError('');
                                      try {
                                        await write(`/wxarc/approvals/${a.code}`, 'POST', { outcome });
                                      } catch (e) {
                                        setError(errMessage(e));
                                      } finally {
                                        setBusy(false);
                                      }
                                    },
                                  },
                                  outcome === 'allowed-task'
                                    ? '批准本轮任务'
                                    : outcome === 'allowed-once'
                                      ? '允许这一次'
                                      : '拒绝',
                                ),
                            ),
                          ),
                      ),
                    ),
                  ),
                h('h3', null, '处理记录'),
                (data?.jobs || []).length
                  ? (data?.jobs || []).map((j) =>
                      h(
                        'article',
                        { key: j.id, className: 'wxarc-job' },
                        h('div', { className: 'wxarc-title' }, `${j.rule.title}：${jobNames[j.status] || j.status}`),
                        h('p', { className: 'wxarc-text' }, j.event.text),
                        j.event.personaName && h('small', null, `回复人物：${j.event.personaName}`),
                        j.decision?.action === 'image' && h('p', null, '图片：' + j.decision.image),
                        j.decision?.action === 'sticker' &&
                          h(
                            'p',
                            { className: 'wxarc-text' },
                            formatStickerDecision(j.decision),
                          ),
                        j.decision?.action !== 'sticker' &&
                          j.decision?.text &&
                          h(
                            'p',
                            { className: 'wxarc-text' },
                            `回复：${replyText(j.decision.text)}`,
                          ),
                        j.event.image?.status === 'read' &&
                          h('p', { className: 'wxarc-note' }, '已将实际图片附加到 DSH 会话'),
                        j.event.article?.status === 'read' &&
                          h('p', { className: 'wxarc-note' }, `已读取文章正文 ${j.event.article.chars} 字符`),
                        h('small', null, j.detail),
                        j.event.dshSessionId &&
                          h(
                            'button',
                            { onClick: () => openSession(j.event.dshSessionId!) },
                            '打开 DSH 会话',
                          ),
                        j.event.kind === 'text' &&
                          j.event.local_type % 4294967296 === 49 &&
                          j.event.text.startsWith('[链接]') &&
                          h(
                            'button',
                            {
                              disabled: busy || data?.status.active,
                              onClick: async () => {
                                setBusy(true);
                                setError('');
                                setArticlePreview(null);
                                try {
                                  setArticlePreview(
                                    await write<ArticlePreviewResult>(
                                      `/wxarc/events/${j.event_seq}/article-preview`,
                                      'POST',
                                      { revision: data?.revision },
                                    ),
                                  );
                                } catch (e) {
                                  setError(errMessage(e));
                                } finally {
                                  setBusy(false);
                                }
                              },
                            },
                            '阅读全文并重新分析（不发送）',
                          ),
                        j.event.dshRunId &&
                          ['failed', 'cancelled', 'manual'].includes(j.status) &&
                          h(
                            'button',
                            {
                              disabled: busy,
                              onClick: async () => {
                                setBusy(true);
                                setError('');
                                try {
                                  await write(`/wxarc/jobs/${j.id}/resume`, 'POST', {
                                    revision: data?.revision,
                                  });
                                  setNotice('已回到原 DSH 会话继续，先检查已执行的操作。');
                                } catch (e) {
                                  setError(errMessage(e));
                                } finally {
                                  setBusy(false);
                                }
                              },
                            },
                            '继续 DSH 任务',
                          ),
                        !j.event.dshRunId &&
                          ['failed', 'cancelled', 'ignored'].includes(j.status) &&
                          h(
                            'button',
                            {
                              disabled: busy || data?.status.active,
                              onClick: async () => {
                                setBusy(true);
                                setError('');
                                try {
                                  await write(`/wxarc/events/${j.event_seq}/process`, 'POST', {
                                    revision: data?.revision,
                                  });
                                  setNotice('已重新排队，请查看处理记录。');
                                } catch (e) {
                                  setError(errMessage(e));
                                } finally {
                                  setBusy(false);
                                }
                              },
                            },
                            '重新处理',
                          ),
                        j.status === 'draft' &&
                          h(
                            'div',
                            null,
                            h(
                              'button',
                              {
                                disabled: busy || data?.status.active,
                                onClick: async () => {
                                  setBusy(true);
                                  setError('');
                                  try {
                                    await write(`/wxarc/jobs/${j.id}/send`, 'POST', {});
                                    setNotice('已执行发送流程，请查看处理结果。');
                                  } catch (e) {
                                    setError(errMessage(e));
                                  } finally {
                                    setBusy(false);
                                  }
                                },
                              },
                              '通过微信发送这条草稿',
                            ),
                          ),
                      ),
                    )
                  : h('p', { className: 'wxarc-sub' }, '尚无处理记录。'),
              )
            : h('p', null, '正在读取自动处理设置…'),
        );
      }

      const STICKER_PAGE_SIZE = 24;
      const MAX_STICKER_UPLOAD_BYTES = 16 * 1024 * 1024;
      const STICKER_SOURCE_BADGES: Record<StickerSource, string> = {
        harvest: '群聊收纳',
        search: '搜图收纳',
        manual: '手动导入',
      };
      const STICKER_SOURCE_FILTERS: Array<{ value: '' | StickerSource; label: string }> = [
        { value: '', label: '全部' },
        { value: 'harvest', label: '自动收纳' },
        { value: 'search', label: '搜图收纳' },
        { value: 'manual', label: '手动导入' },
      ];

      function StickerImportPanel({
        onClose,
        onImported,
      }: {
        onClose: () => void;
        onImported: (message: string) => void;
      }): ReactElement {
        const [mode, setMode] = useState<'file' | 'path'>('file');
        const [selectedFile, setSelectedFile] = useState<SelectedImportFile | null>(null);
        const [filePath, setFilePath] = useState('');
        const [caption, setCaption] = useState('');
        const [tagsInput, setTagsInput] = useState('');
        const [dragOver, setDragOver] = useState(false);
        const [busy, setBusy] = useState(false);
        const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(
          null,
        );
        const fileInputRef = useRef<HTMLInputElement | null>(null);

        const readFile = (file: File): void => {
          setFeedback(null);
          if (!/\.(gif|png|jpe?g|webp)$/i.test(file.name) && !/^image\/(gif|png|jpeg|webp)$/i.test(file.type)) {
            setFeedback({ kind: 'err', text: '仅支持 .gif、.png、.jpg、.jpeg 或 .webp 图片文件。' });
            return;
          }
          if (file.size < 1 || file.size > MAX_STICKER_UPLOAD_BYTES) {
            setFeedback({ kind: 'err', text: '图片不能为空且大小不能超过 16 MiB。' });
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            const result = typeof reader.result === 'string' ? reader.result : '';
            const idx = result.indexOf(',');
            const dataBase64 = idx >= 0 ? result.slice(idx + 1) : result;
            if (!dataBase64) {
              setFeedback({ kind: 'err', text: '读取图片内容失败，请重试。' });
              return;
            }
            setSelectedFile({
              dataBase64,
              previewUrl: result,
              filename: file.name,
              mime: file.type || '',
              size: file.size,
            });
          };
          reader.onerror = () => {
            setFeedback({ kind: 'err', text: '读取本地图片失败，请重试。' });
          };
          reader.readAsDataURL(file);
        };

        const handleFileChange = (e: ChangeEvent): void => {
          const file = e.target.files?.[0];
          if (file) readFile(file);
          if (fileInputRef.current) fileInputRef.current.value = '';
        };

        const handleDrop = (e: DropLikeEvent): void => {
          e.preventDefault();
          e.stopPropagation();
          setDragOver(false);
          const file = e.dataTransfer?.files?.[0];
          if (file) readFile(file);
        };

        const resetForm = (): void => {
          setSelectedFile(null);
          setFilePath('');
          setCaption('');
          setTagsInput('');
          setFeedback(null);
        };

        const submitImport = async (): Promise<void> => {
          const parsedTags = parseTagsInput(tagsInput);
          const trimmedCaption = caption.trim();
          const trimmedPath = filePath.trim();
          if (mode === 'file' && !selectedFile) {
            setFeedback({ kind: 'err', text: '请先选择或拖入一张图片。' });
            return;
          }
          if (mode === 'path' && !trimmedPath) {
            setFeedback({ kind: 'err', text: '请输入本机图片的绝对路径。' });
            return;
          }
          setBusy(true);
          setFeedback(null);
          try {
            const body =
              mode === 'file' && selectedFile
                ? {
                    dataBase64: selectedFile.dataBase64,
                    filename: selectedFile.filename,
                    ...(selectedFile.mime ? { mime: selectedFile.mime } : {}),
                    ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
                    ...(trimmedCaption ? { caption: trimmedCaption } : {}),
                  }
                : {
                    filePath: trimmedPath,
                    ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
                    ...(trimmedCaption ? { caption: trimmedCaption } : {}),
                  };
            const res = await requestJson<StickerImportResponse>('/wxarc/stickers/import', 'POST', body);
            if (res.added) {
              const label = res.item?.caption || res.item?.id || '新表情';
              resetForm();
              setFeedback({ kind: 'ok', text: `已成功导入表情库：${label}` });
              onImported(`已导入表情：${label}`);
            } else if (res.duplicate) {
              setFeedback({
                kind: 'warn',
                text: `该图片已在表情库中（重复表情${res.item?.id ? `：${res.item.id}` : ''}），未重复添加。`,
              });
            } else {
              setFeedback({
                kind: 'err',
                text: `导入未完成：${res.error || res.skipped || '图片无法入库'}`,
              });
            }
          } catch (e) {
            setFeedback({ kind: 'err', text: errMessage(e) });
          } finally {
            setBusy(false);
          }
        };

        const previewTags = parseTagsInput(tagsInput);

        return h(
          'section',
          { className: 'wxarc-import-box', 'aria-label': '手动导入表情' },
          h(
            'div',
            { className: 'wxarc-import-head' },
            h('h2', null, '手动导入表情'),
            h('button', { type: 'button', onClick: onClose }, '收起'),
          ),
          h(
            'div',
            { className: 'wxarc-import-modes' },
            h(
              'button',
              {
                type: 'button',
                className: `wxarc-filter-pill ${mode === 'file' ? 'active' : ''}`,
                onClick: () => {
                  setMode('file');
                  setFeedback(null);
                },
              },
              '上传本地图片',
            ),
            h(
              'button',
              {
                type: 'button',
                className: `wxarc-filter-pill ${mode === 'path' ? 'active' : ''}`,
                onClick: () => {
                  setMode('path');
                  setFeedback(null);
                },
              },
              '输入本机路径',
            ),
          ),
          mode === 'file'
            ? h(
                'div',
                {
                  className: `wxarc-dropzone ${dragOver ? 'dragover' : ''}`,
                  role: 'button',
                  tabIndex: 0,
                  onClick: () => fileInputRef.current?.click(),
                  onKeyDown: (e: KeyEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  },
                  onDragOver: (e: DropLikeEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!dragOver) setDragOver(true);
                  },
                  onDragLeave: (e: DropLikeEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setDragOver(false);
                  },
                  onDrop: handleDrop,
                },
                h('input', {
                  ref: fileInputRef,
                  type: 'file',
                  accept: '.gif,.png,.jpg,.jpeg,.webp,image/gif,image/png,image/jpeg,image/webp',
                  onChange: handleFileChange,
                }),
                selectedFile
                  ? h(
                      'div',
                      { className: 'wxarc-import-preview' },
                      h('img', { src: selectedFile.previewUrl, alt: selectedFile.filename }),
                      h(
                        'div',
                        null,
                        h('div', { className: 'wxarc-title' }, selectedFile.filename),
                        h(
                          'div',
                          { className: 'wxarc-sub' },
                          `${formatBytes(selectedFile.size)} · 点击或拖入新图片可更换`,
                        ),
                      ),
                    )
                  : h(
                      'div',
                      null,
                      h('strong', null, '点击选择图片，或直接拖拽到此处'),
                      h('p', { className: 'wxarc-sub' }, '支持 GIF / PNG / JPG / WebP，最大 16 MiB'),
                    ),
              )
            : h(
                'label',
                { className: 'wxarc-modal-field' },
                '本机图片绝对路径',
                h('input', {
                  value: filePath,
                  placeholder: '例如 /Users/v1ki/Pictures/meme.gif',
                  disabled: busy,
                  onChange: (e: ChangeEvent) => setFilePath(e.target.value),
                }),
              ),
          h(
            'div',
            { className: 'wxarc-import-fields' },
            h(
              'label',
              null,
              '说明（可选，留空自动识别）',
              h('input', {
                value: caption,
                maxLength: 200,
                placeholder: '例如：开心比耶、摸鱼中',
                disabled: busy,
                onChange: (e: ChangeEvent) => setCaption(e.target.value),
              }),
            ),
            h(
              'label',
              null,
              '标签（可选，逗号或空格分隔）',
              h('input', {
                value: tagsInput,
                maxLength: 200,
                placeholder: '例如：开心 摸鱼 哈哈',
                disabled: busy,
                onChange: (e: ChangeEvent) => setTagsInput(e.target.value),
              }),
            ),
          ),
          previewTags.length > 0 &&
            h(
              'div',
              { className: 'wxarc-sticker-tags', style: { marginTop: '10px' } },
              ...previewTags.map((tag) => h('span', { key: tag, className: 'wxarc-chip' }, `#${tag}`)),
            ),
          feedback &&
            h(
              'p',
              {
                className:
                  feedback.kind === 'ok'
                    ? 'wxarc-notice-ok'
                    : feedback.kind === 'warn'
                      ? 'wxarc-notice-warn'
                      : 'wxarc-notice-err',
                role: feedback.kind === 'err' ? 'alert' : 'status',
              },
              feedback.text,
            ),
          h(
            'div',
            { className: 'wxarc-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'wxarc-primary',
                disabled: busy || (mode === 'file' ? !selectedFile : !filePath.trim()),
                onClick: submitImport,
              },
              busy ? '正在导入…' : '导入表情库',
            ),
            h('button', { type: 'button', disabled: busy, onClick: resetForm }, '重置'),
          ),
        );
      }

      function StickerEditModal({
        item,
        onClose,
        onSaved,
        onAutoTagged,
      }: {
        item: StickerItem;
        onClose: () => void;
        onSaved: (updated: StickerItem) => void;
        onAutoTagged: (updated: StickerItem) => void;
      }): ReactElement {
        const [caption, setCaption] = useState(item.caption || '');
        const [tags, setTags] = useState<string[]>(() => [...item.tags]);
        const [tagInput, setTagInput] = useState('');
        const [busy, setBusy] = useState(false);
        const [autoTagging, setAutoTagging] = useState(false);
        const [error, setError] = useState('');
        const [statusMsg, setStatusMsg] = useState('');

        const locked = busy || autoTagging;

        useEffect(() => {
          const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape' && !locked) onClose();
          };
          window.addEventListener('keydown', onKey);
          return () => window.removeEventListener('keydown', onKey);
        }, [locked, onClose]);

        const addPendingTags = (): void => {
          const added = parseTagsInput(tagInput);
          if (!added.length) return;
          setTags((prev) => Array.from(new Set([...prev, ...added])));
          setTagInput('');
        };

        const removeTag = (target: string): void => {
          setTags((prev) => prev.filter((t) => t !== target));
        };

        const runAiRecognize = async (): Promise<void> => {
          setAutoTagging(true);
          setError('');
          setStatusMsg('');
          try {
            const res = await requestJson<StickerAutoTagResponse>(
              `/wxarc/stickers/${encodeURIComponent(item.id)}/auto-tag`,
              'POST',
              { overwrite: true },
            );
            setCaption(res.item.caption || res.generated.caption || '');
            setTags([...(res.item.tags || res.generated.tags || [])]);
            setTagInput('');
            onAutoTagged(res.item);
            setStatusMsg('AI 已重新识图并更新标签，可直接关闭或微调后再次保存。');
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setAutoTagging(false);
          }
        };

        const save = async (): Promise<void> => {
          const extra = parseTagsInput(tagInput);
          const finalTags = Array.from(new Set([...tags, ...extra]));
          setBusy(true);
          setError('');
          setStatusMsg('');
          try {
            const res = await requestJson<StickerPatchResponse>(
              `/wxarc/stickers/${encodeURIComponent(item.id)}`,
              'PATCH',
              {
                caption: caption.trim(),
                tags: finalTags,
              },
            );
            onSaved(res.item);
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setBusy(false);
          }
        };

        return h(
          'div',
          {
            className: 'wxarc-modal-backdrop',
            role: 'dialog',
            'aria-modal': true,
            'aria-label': '编辑表情标签与说明',
            onClick: (e: ClickEvent) => {
              if (e.target === e.currentTarget && !locked) onClose();
            },
          },
          h(
            'div',
            { className: 'wxarc-modal' },
            h(
              'div',
              { className: 'wxarc-modal-head' },
              h('h2', null, '编辑表情标签'),
              h('button', { type: 'button', disabled: locked, onClick: onClose }, '关闭'),
            ),
            h(
              'div',
              { className: 'wxarc-modal-preview' },
              h('img', { src: item.imageUrl, alt: item.caption || item.id }),
              h(
                'div',
                null,
                h('div', { className: 'wxarc-title' }, item.id),
                h(
                  'div',
                  { className: 'wxarc-sub' },
                  `${STICKER_SOURCE_BADGES[item.source] || item.source} · ${item.animated ? '动图' : '静图'} · ${item.width}×${item.height} · ${formatBytes(item.bytes)}`,
                ),
                h('div', { className: 'wxarc-sub' }, `已使用 ${item.useCount} 次`),
              ),
            ),
            error && h('p', { className: 'wxarc-notice-err', role: 'alert' }, error),
            statusMsg && h('p', { className: 'wxarc-notice-ok', role: 'status' }, statusMsg),
            h(
              'label',
              { className: 'wxarc-modal-field' },
              '表情说明',
              h('input', {
                value: caption,
                maxLength: 200,
                disabled: locked,
                placeholder: '用一句话描述这个表情的画面或情绪',
                onChange: (e: ChangeEvent) => setCaption(e.target.value),
              }),
            ),
            h(
              'div',
              { className: 'wxarc-modal-field' },
              h('span', null, '标签列表'),
              h(
                'div',
                { className: 'wxarc-chip-list' },
                tags.length > 0
                  ? tags.map((tag) =>
                      h(
                        'span',
                        { key: tag, className: 'wxarc-chip' },
                        `#${tag}`,
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: locked,
                            'aria-label': `移除标签 ${tag}`,
                            onClick: () => removeTag(tag),
                          },
                          '×',
                        ),
                      ),
                    )
                  : h('span', { className: 'wxarc-sub' }, '暂无标签，可在下方添加。'),
              ),
              h(
                'div',
                { className: 'wxarc-tag-adder' },
                h('input', {
                  value: tagInput,
                  maxLength: 200,
                  disabled: locked,
                  placeholder: '输入标签（逗号或空格分隔），回车添加',
                  onChange: (e: ChangeEvent) => setTagInput(e.target.value),
                  onKeyDown: (e: KeyEvent) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPendingTags();
                    }
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: locked || !tagInput.trim(),
                    onClick: addPendingTags,
                  },
                  '添加标签',
                ),
              ),
            ),
            h(
              'div',
              { className: 'wxarc-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'wxarc-primary',
                  disabled: locked,
                  onClick: save,
                },
                busy ? '正在保存…' : '保存修改',
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: locked,
                  onClick: runAiRecognize,
                },
                autoTagging ? '识别中…' : 'AI 重新识图',
              ),
              h('button', { type: 'button', disabled: locked, onClick: onClose }, '取消'),
            ),
          ),
        );
      }

      function StickerLibraryPanel(): ReactElement {
        const [items, setItems] = useState<StickerItem[]>([]);
        const [stats, setStats] = useState<StickerStats | null>(null);
        const [total, setTotal] = useState(0);
        const [hasMore, setHasMore] = useState(false);
        const [searchInput, setSearchInput] = useState('');
        const [appliedQuery, setAppliedQuery] = useState('');
        const [sourceFilter, setSourceFilter] = useState<'' | StickerSource>('');
        const [animatedOnly, setAnimatedOnly] = useState(false);
        const [page, setPage] = useState(0);
        const [reloadTick, setReloadTick] = useState(0);
        const [loading, setLoading] = useState(true);
        const [error, setError] = useState('');
        const [notice, setNotice] = useState('');
        const [showImport, setShowImport] = useState(false);
        const [editing, setEditing] = useState<StickerItem | null>(null);
        const [confirmDeleteId, setConfirmDeleteId] = useState('');
        const [deletingId, setDeletingId] = useState('');
        const [autoTaggingId, setAutoTaggingId] = useState('');
        const [batchTagging, setBatchTagging] = useState(false);

        useEffect(() => {
          const trimmed = searchInput.trim();
          if (trimmed === appliedQuery) return;
          const timer = setTimeout(() => {
            setAppliedQuery(trimmed);
            setPage(0);
          }, 300);
          return () => clearTimeout(timer);
        }, [searchInput, appliedQuery]);

        useEffect(() => {
          const abort = new AbortController();
          const load = async (): Promise<void> => {
            setLoading(true);
            try {
              const params = new URLSearchParams();
              if (appliedQuery) params.set('query', appliedQuery);
              if (sourceFilter) params.set('source', sourceFilter);
              if (animatedOnly) params.set('animatedOnly', '1');
              params.set('limit', String(STICKER_PAGE_SIZE));
              params.set('offset', String(page * STICKER_PAGE_SIZE));
              const data = await api<StickerListResponse>(
                `/wxarc/stickers?${params.toString()}`,
                abort.signal,
              );
              if (!abort.signal.aborted) {
                setItems(data.items);
                setStats(data.stats);
                setTotal(data.total);
                setHasMore(data.hasMore);
                setError('');
              }
            } catch (e) {
              if (!abort.signal.aborted) setError(errMessage(e));
            } finally {
              if (!abort.signal.aborted) setLoading(false);
            }
          };
          load();
          return () => abort.abort();
        }, [appliedQuery, sourceFilter, animatedOnly, page, reloadTick]);

        const commitSearch = (): void => {
          const trimmed = searchInput.trim();
          setAppliedQuery(trimmed);
          setPage(0);
          if (trimmed === appliedQuery && page === 0) {
            setReloadTick((n) => n + 1);
          }
        };

        const clearSearch = (): void => {
          setSearchInput('');
          setAppliedQuery('');
          setPage(0);
        };

        const toggleTagFilter = (tag: string): void => {
          if (appliedQuery === tag) {
            clearSearch();
            return;
          }
          setSearchInput(tag);
          setAppliedQuery(tag);
          setPage(0);
        };

        const deleteSticker = async (id: string): Promise<void> => {
          setDeletingId(id);
          setError('');
          setNotice('');
          try {
            await requestJson<StickerDeleteResponse>(
              `/wxarc/stickers/${encodeURIComponent(id)}`,
              'DELETE',
            );
            setConfirmDeleteId('');
            setNotice('已删除该表情。');
            if (items.length <= 1 && page > 0) {
              setPage((p) => Math.max(0, p - 1));
            } else {
              setReloadTick((n) => n + 1);
            }
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setDeletingId('');
          }
        };

        const autoTagSticker = async (item: StickerItem): Promise<void> => {
          setAutoTaggingId(item.id);
          setConfirmDeleteId('');
          setError('');
          setNotice('');
          try {
            const res = await requestJson<StickerAutoTagResponse>(
              `/wxarc/stickers/${encodeURIComponent(item.id)}/auto-tag`,
              'POST',
              { overwrite: false },
            );
            setItems((prev) => prev.map((it) => (it.id === res.item.id ? res.item : it)));
            const desc = res.item.caption || res.item.id;
            setNotice(`已完成 AI 识图：${desc}（共 ${res.item.tags.length} 个标签）。`);
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setAutoTaggingId('');
          }
        };

        const autoTagMissing = async (): Promise<void> => {
          setBatchTagging(true);
          setError('');
          setNotice('');
          try {
            const res = await requestJson<StickerAutoTagMissingResponse>(
              '/wxarc/stickers/auto-tag-missing',
              'POST',
              { limit: 10 },
            );
            if (res.tagged > 0) {
              const extra = [
                res.failed > 0 ? `${res.failed} 张失败` : '',
                res.skipped > 0 ? `${res.skipped} 张跳过` : '',
              ]
                .filter(Boolean)
                .join('，');
              setNotice(
                `已自动识别并补全 ${res.tagged} 张表情标签${extra ? `（${extra}）` : ''}。`,
              );
              setReloadTick((n) => n + 1);
            } else if (res.failed > 0) {
              setError(
                `未能补全标签：${res.failed} 张识别失败${res.skipped > 0 ? `，${res.skipped} 张跳过` : ''}。`,
              );
            } else {
              setNotice('没有需要补全标签的表情。');
            }
          } catch (e) {
            setError(errMessage(e));
          } finally {
            setBatchTagging(false);
          }
        };

        const totalPages = Math.max(1, Math.ceil(total / STICKER_PAGE_SIZE));
        const staticCount = stats ? Math.max(0, stats.totalCount - stats.animatedCount) : 0;

        return h(
          'section',
          { 'aria-label': '表情库管理' },
          stats &&
            h(
              'div',
              { className: 'wxarc-sticker-stats' },
              h(
                'div',
                { className: 'wxarc-stat-card' },
                h('div', { className: 'wxarc-stat-label' }, '表情总数'),
                h('div', { className: 'wxarc-stat-value' }, `${stats.totalCount} 张`),
                h('div', { className: 'wxarc-stat-sub' }, `当前筛选命中 ${total} 张`),
              ),
              h(
                'div',
                { className: 'wxarc-stat-card' },
                h('div', { className: 'wxarc-stat-label' }, '动图数量'),
                h('div', { className: 'wxarc-stat-value' }, `${stats.animatedCount} 张`),
                h('div', { className: 'wxarc-stat-sub' }, `静图 ${staticCount} 张`),
              ),
              h(
                'div',
                { className: 'wxarc-stat-card' },
                h('div', { className: 'wxarc-stat-label' }, '占用空间'),
                h('div', { className: 'wxarc-stat-value' }, formatBytes(stats.totalBytes)),
                h('div', { className: 'wxarc-stat-sub' }, '本地表情库存储'),
              ),
              h(
                'div',
                { className: 'wxarc-stat-card' },
                h('div', { className: 'wxarc-stat-label' }, '来源分布'),
                h(
                  'div',
                  { className: 'wxarc-stat-sub', style: { marginTop: '6px' } },
                  `群聊收纳 ${stats.bySource.harvest} · 搜图收纳 ${stats.bySource.search} · 手动导入 ${stats.bySource.manual}`,
                ),
              ),
            ),
          h(
            'div',
            { className: 'wxarc-sticker-toolbar' },
            h(
              'div',
              { className: 'wxarc-sticker-search' },
              h('input', {
                value: searchInput,
                maxLength: 200,
                placeholder: '搜索说明或标签，回车立即查找',
                'aria-label': '搜索表情库',
                onChange: (e: ChangeEvent) => setSearchInput(e.target.value),
                onKeyDown: (e: KeyEvent) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitSearch();
                  }
                },
              }),
              h(
                'button',
                { type: 'button', className: 'wxarc-primary', onClick: commitSearch },
                '搜索',
              ),
              (searchInput || appliedQuery) &&
                h('button', { type: 'button', onClick: clearSearch }, '清空'),
              h(
                'button',
                {
                  type: 'button',
                  className: showImport ? '' : 'wxarc-primary',
                  onClick: () => setShowImport((v) => !v),
                },
                showImport ? '收起导入' : '+ 手动导入',
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: batchTagging || Boolean(autoTaggingId),
                  onClick: autoTagMissing,
                },
                batchTagging ? '识别中…' : 'AI 补全标签',
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: loading || batchTagging,
                  onClick: () => setReloadTick((n) => n + 1),
                },
                loading ? '加载中…' : '刷新',
              ),
            ),
            h(
              'div',
              { className: 'wxarc-sticker-filters' },
              h(
                'div',
                { className: 'wxarc-pill-group', role: 'group', 'aria-label': '按来源筛选' },
                ...STICKER_SOURCE_FILTERS.map((opt) =>
                  h(
                    'button',
                    {
                      key: opt.value || 'all',
                      type: 'button',
                      className: `wxarc-filter-pill ${sourceFilter === opt.value ? 'active' : ''}`,
                      onClick: () => {
                        setSourceFilter(opt.value);
                        setPage(0);
                      },
                    },
                    opt.label,
                  ),
                ),
              ),
              h(
                'label',
                { className: 'wxarc-check-label' },
                h('input', {
                  type: 'checkbox',
                  checked: animatedOnly,
                  onChange: (e: ChangeEvent) => {
                    setAnimatedOnly(Boolean(e.target.checked));
                    setPage(0);
                  },
                }),
                '仅看动图',
              ),
            ),
            appliedQuery &&
              h(
                'div',
                { className: 'wxarc-active-query' },
                h('span', null, `当前搜索：「${appliedQuery}」`),
                h('button', { type: 'button', onClick: clearSearch }, '清除筛选'),
              ),
          ),
          showImport &&
            h(StickerImportPanel, {
              onClose: () => setShowImport(false),
              onImported: (msg: string) => {
                setNotice(msg);
                setPage(0);
                setReloadTick((n) => n + 1);
              },
            }),
          error && h('p', { className: 'wxarc-notice-err', role: 'alert' }, error),
          notice && h('p', { className: 'wxarc-notice-ok', role: 'status' }, notice),
          items.length > 0
            ? h(
                'div',
                { className: 'wxarc-sticker-grid' },
                ...items.map((item) =>
                  h(
                    'article',
                    { key: item.id, className: 'wxarc-sticker-card' },
                    h(
                      'div',
                      { className: 'wxarc-sticker-thumb' },
                      h('img', {
                        src: item.imageUrl || `/wxarc/stickers/${encodeURIComponent(item.id)}/image`,
                        alt: item.caption || item.id,
                        loading: 'lazy',
                      }),
                      h(
                        'span',
                        { className: 'wxarc-sticker-badge left' },
                        STICKER_SOURCE_BADGES[item.source] || item.source,
                      ),
                      h(
                        'span',
                        { className: `wxarc-sticker-badge right ${item.animated ? 'anim' : ''}` },
                        item.animated ? '动图' : '静图',
                      ),
                    ),
                    h(
                      'div',
                      { className: 'wxarc-sticker-body' },
                      h(
                        'div',
                        { className: `wxarc-sticker-caption ${item.caption ? '' : 'muted'}` },
                        item.caption || '（暂无说明）',
                      ),
                      h(
                        'div',
                        { className: 'wxarc-sticker-tags' },
                        item.tags.length > 0
                          ? item.tags.map((tag) =>
                              h(
                                'button',
                                {
                                  key: tag,
                                  type: 'button',
                                  className: `wxarc-tag-pill ${appliedQuery === tag ? 'active' : ''}`,
                                  title: `按标签「${tag}」筛选`,
                                  onClick: () => toggleTagFilter(tag),
                                },
                                `#${tag}`,
                              ),
                            )
                          : h('span', { className: 'wxarc-sub' }, '无标签'),
                      ),
                      h(
                        'div',
                        { className: 'wxarc-sticker-meta' },
                        h('span', null, `${item.width}×${item.height}`),
                        h('span', null, formatBytes(item.bytes)),
                        h('span', null, `已用 ${item.useCount} 次`),
                      ),
                      h(
                        'div',
                        { className: 'wxarc-sticker-actions' },
                        confirmDeleteId === item.id
                          ? h(
                              React.Fragment,
                              null,
                              h('span', { className: 'wxarc-error' }, '确认删除？'),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'wxarc-danger-solid',
                                  disabled: deletingId === item.id,
                                  onClick: () => deleteSticker(item.id),
                                },
                                deletingId === item.id ? '删除中…' : '确认删除',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: deletingId === item.id,
                                  onClick: () => setConfirmDeleteId(''),
                                },
                                '取消',
                              ),
                            )
                          : h(
                              React.Fragment,
                              null,
                              h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: Boolean(autoTaggingId) || batchTagging,
                                  title:
                                    item.caption.trim() || item.tags.length > 0
                                      ? '使用 AI 补充识别标签（保留已有内容）'
                                      : '使用 AI 识别表情说明与标签',
                                  onClick: () => autoTagSticker(item),
                                },
                                autoTaggingId === item.id ? '识别中…' : 'AI 识图',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: autoTaggingId === item.id || batchTagging,
                                  onClick: () => {
                                    setNotice('');
                                    setError('');
                                    setEditing(item);
                                  },
                                },
                                '编辑标签',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'wxarc-danger',
                                  disabled: autoTaggingId === item.id || batchTagging,
                                  onClick: () => setConfirmDeleteId(item.id),
                                },
                                '删除',
                              ),
                            ),
                      ),
                    ),
                  ),
                ),
              )
            : h(
                'div',
                { className: 'wxarc-feed' },
                h(
                  'div',
                  { className: 'wxarc-empty' },
                  loading
                    ? '正在加载表情库…'
                    : appliedQuery || sourceFilter || animatedOnly
                      ? '当前筛选条件下没有匹配的表情。'
                      : '表情库还没有表情。可在群聊中自动收纳，或点击上方「+ 手动导入」添加本地图片。',
                ),
              ),
          h(
            'div',
            { className: 'wxarc-foot' },
            h(
              'span',
              null,
              `共 ${total} 张表情 · 第 ${page + 1} / ${totalPages} 页`,
            ),
            h(
              'div',
              null,
              h(
                'button',
                {
                  type: 'button',
                  disabled: page === 0 || loading,
                  onClick: () => setPage((p) => Math.max(0, p - 1)),
                },
                '上一页',
              ),
              ' ',
              h(
                'button',
                {
                  type: 'button',
                  disabled: !hasMore || loading,
                  onClick: () => setPage((p) => p + 1),
                },
                '下一页',
              ),
            ),
          ),
          editing &&
            h(StickerEditModal, {
              item: editing,
              onClose: () => setEditing(null),
              onSaved: (updated: StickerItem) => {
                setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
                setEditing(null);
                setNotice('已更新表情标签与说明。');
              },
              onAutoTagged: (updated: StickerItem) => {
                setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
                setEditing(updated);
              },
            }),
        );
      }

      function Panel(): ReactElement {
        const [activeTab, setActiveTab] = useState<'feed' | 'stickers'>('feed');
        const [status, setStatus] = useState<StatusResponse | null>(null);
        const [events, setEvents] = useState<FeedEvent[]>([]);
        const [error, setError] = useState('');
        const [kind, setKind] = useState('');
        const [query, setQuery] = useState('');
        const [paused, setPaused] = useState(false);
        const [before, setBefore] = useState(0);
        const [refresh, setRefresh] = useState(0);
        useEffect(() => {
          const abort = new AbortController();
          let timer: number | undefined;
          const update = async (): Promise<void> => {
            try {
              const q = new URLSearchParams({
                kind,
                query,
                before: String(before),
                limit: '100',
              });
              const [s, result] = await Promise.all([
                api<StatusResponse>('/wxarc/status', abort.signal),
                api<{ events: FeedEvent[] }>(`/wxarc/events?${q}`, abort.signal),
              ]);
              if (!abort.signal.aborted) {
                setStatus(s);
                setEvents(result.events);
                setError('');
              }
            } catch (err) {
              if (!abort.signal.aborted) setError(errMessage(err));
            }
            if (!abort.signal.aborted && !paused) timer = setTimeout(update, 3000);
          };
          update();
          return () => {
            abort.abort();
            clearTimeout(timer);
          };
        }, [kind, query, before, paused, refresh]);

        const time = (ts?: number): string =>
          ts ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '时间未知';

        return h(
          'section',
          { className: 'wxarc-panel', 'aria-label': '微信消息监听' },
          h('style', null, css),
          h(
            'div',
            { className: 'wxarc-wrap' },
            h(
              'header',
              { className: 'wxarc-head' },
              h(
                'div',
                null,
                h('h1', null, '微信消息'),
                h('p', { className: 'wxarc-sub' }, '来自这台 Mac mini 的 wxarc'),
              ),
              h(
                'span',
                {
                  className: `wxarc-state ${status?.healthy && !error ? '' : 'bad'}`,
                  role: 'status',
                },
                error
                  ? '连接中断'
                  : status?.healthy
                    ? '监听正常'
                    : status?.connected
                      ? '采集需检查'
                      : '连接中断或等待连接',
              ),
            ),
            h(
              'nav',
              { className: 'wxarc-tabs', role: 'tablist', 'aria-label': '微信面板功能切换' },
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': activeTab === 'feed',
                  className: `wxarc-tab ${activeTab === 'feed' ? 'active' : ''}`,
                  onClick: () => setActiveTab('feed'),
                },
                '消息与设置',
              ),
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': activeTab === 'stickers',
                  className: `wxarc-tab ${activeTab === 'stickers' ? 'active' : ''}`,
                  onClick: () => setActiveTab('stickers'),
                },
                '表情库',
              ),
            ),
            activeTab === 'stickers'
              ? h(StickerLibraryPanel)
              : h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'wxarc-details' },
              h(
                'p',
                null,
                status
                  ? `已缓存 ${status.retained} 条消息。每类最多保留 ${status.retainPerStream.toLocaleString()} 条。`
                  : '正在读取监听状态…',
              ),
              h(
                'p',
                { className: 'wxarc-sub' },
                status?.lastSuccess
                  ? `最近同步：${new Date(status.lastSuccess).toLocaleString('zh-CN', { hour12: false })}`
                  : '首次连接后将补采已有事件。',
              ),
              status?.lastError && h('p', { className: 'wxarc-error' }, status.lastError),
              status?.connected &&
                !status.healthy &&
                h(
                  'p',
                  { className: 'wxarc-error' },
                  'wxarc 采集未就绪或数据未更新，请确认微信已登录，并检查 wxarc 服务。',
                ),
            ),
            error && h('p', { className: 'wxarc-error', role: 'alert' }, error),
            h(NativeSessions),
            h(PersonaPanel),
            h(AutomationPanel),
            h(
              'div',
              { className: 'wxarc-bar' },
              h(
                'select',
                {
                  value: kind,
                  'aria-label': '消息类型',
                  onChange: (e: ChangeEvent) => {
                    setKind(e.target.value);
                    setBefore(0);
                  },
                },
                h('option', { value: '' }, '全部消息'),
                ...Object.entries(labels).map(([key, text]) =>
                  h('option', { key, value: key }, text),
                ),
              ),
              h('input', {
                value: query,
                maxLength: 200,
                placeholder: '搜索联系人、会话或正文',
                'aria-label': '搜索消息',
                onChange: (e: ChangeEvent) => {
                  setQuery(e.target.value);
                  setBefore(0);
                },
              }),
              h('button', { onClick: () => setPaused(!paused) }, paused ? '恢复刷新' : '暂停刷新'),
              h('button', { onClick: () => setRefresh(refresh + 1) }, '刷新'),
            ),
            h(
              'div',
              { className: 'wxarc-feed', 'aria-label': '消息列表' },
              events.length
                ? events.map((e) =>
                    h(
                      'article',
                      { className: 'wxarc-row', key: e.seq },
                      h(
                        'div',
                        { className: 'wxarc-meta' },
                        h('div', { className: 'wxarc-kind' }, labels[e.kind]),
                        h('div', { className: 'wxarc-time' }, time(e.ts)),
                      ),
                      h(
                        'div',
                        null,
                        h(
                          'div',
                          { className: 'wxarc-title' },
                          e.session_name || e.user_name || e.session || '未知会话',
                        ),
                        e.sender &&
                          e.sender !== e.session_name &&
                          h('div', { className: 'wxarc-sub' }, `发送者：${e.sender}`),
                        h(
                          'p',
                          { className: 'wxarc-text' },
                          e.text ||
                            (e.kind === 'media'
                              ? `本地媒体：${e.type || '文件'}`
                              : `非文字消息（类型 ${e.local_type ?? '未知'}）`),
                        ),
                        e.kind !== 'media' &&
                          h(
                            'button',
                            {
                              onClick: async () => {
                                try {
                                  const settings =
                                    await api<{ revision: number }>('/wxarc/automation');
                                  const response = await fetch(`/wxarc/events/${e.seq}/process`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ revision: settings.revision }),
                                  });
                                  const result = (await response.json()) as { error?: string };
                                  if (!response.ok) throw new Error(result.error);
                                  setError('');
                                  setRefresh((x) => x + 1);
                                } catch (err) {
                                  setError(errMessage(err));
                                }
                              },
                            },
                            '处理这条消息',
                          ),
                      ),
                    ),
                  )
                : h(
                    'div',
                    { className: 'wxarc-empty' },
                    query || kind
                      ? '当前筛选没有匹配消息。'
                      : '还没有收到事件。微信同步到本机后，消息会显示在这里。',
                  ),
            ),
            h(
              'div',
              { className: 'wxarc-foot' },
              h(
                'span',
                null,
                paused ? '页面刷新已暂停，后台仍在采集。' : '按接收顺序排列，每 3 秒刷新。',
              ),
              h(
                'div',
                null,
                before > 0 && h('button', { onClick: () => setBefore(0) }, '返回最新'),
                ' ',
                h(
                  'button',
                  {
                    disabled: events.length < 100,
                    onClick: () => {
                      const last = events.at(-1);
                      if (last) setBefore(last.seq);
                    },
                  },
                  '更早消息',
                ),
              ),
            ),
            h(
              'p',
              { className: 'wxarc-note' },
              '消息来自本机已同步的数据。AI 处理与发送行为以展开面板中的设置为准。图片、视频和更早的完整记录请在 wxarc 中查看。',
            ),
                ),
          ),
        );
      }

      function Icon({ size = 20 }: { size?: number }): ReactElement {
        return h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            'aria-hidden': true,
          },
          h('path', { d: 'M20 11a8 8 0 0 1-8 8H7l-4 3v-7a8 8 0 1 1 17-4Z' }),
          h('path', { d: 'M7 10h10M7 14h6' }),
        );
      }

      const inject = ['slots', 'uiWorkspace'];
      function apply(ctx: PluginContext): void {
        openSession = (id: string) => ctx.uiWorkspace.openSession(id);
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL, inject: () => ({}) }, Panel),
        );
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL, order: 12, label: () => '微信消息' },
            Icon,
          ),
        );
      }
      return { inject, apply };
    },
  });
})();
