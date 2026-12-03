/**
 * Goldentown Tasks — SillyTavern UI 扩展（纯前端）
 * 基于 st-catiecli-tasks (MIT) 适配黄金乡公益站网关（gw.windfarbey.cc.cd）
 *
 * 将 SillyTavern 的 Chat Completion 生成请求改为「提交任务 + 增量轮询分片」，
 * 解决手机切后台、WiFi 切换、长思考 Cloudflare 100s 超时导致的断连报废问题。
 */
import { extension_settings, renderExtensionTemplateAsync, getContext } from '../../../extensions.js';
import { saveSettings, saveSettingsDebounced } from '../../../../script.js';
import { chat_completion_sources } from '../../../openai.js';

const MODULE_NAME = 'st-goldentown-tasks';
const GENERATE_URL = '/api/backends/chat-completions/generate';
const DEFAULT_UPSTREAM = 'https://gw.windfarbey.cc.cd';
const GOLDENTOWN_GATEWAY_HOSTS = new Set([
    'gw.windfarbey.cc.cd',
    'llm.windfarbey.cc.cd',
]);

function resolveExtensionPath() {
    try {
        const pathname = new URL('.', import.meta.url).pathname;
        const match = pathname.match(/\/scripts\/extensions\/(.+?)\/?$/);
        if (match?.[1]) {
            return decodeURIComponent(match[1]);
        }
    } catch {
        // ignore and fall back
    }
    return `third-party/${MODULE_NAME}`;
}

const EXTENSION_PATH = resolveExtensionPath();

function getOaiSettings() {
    return getContext()?.chatCompletionSettings ?? {};
}

const defaultSettings = {
    enabled: false,
    apiKey: '',
    forwardReasoningEffort: false,
    pollIntervalMs: 2000,
    busyPollIntervalMs: 250,
    netRetryMax: 3,
    netRetryBaseMs: 1000,
    pollMaxMinutes: 30,
    upstreamOverride: '',
};

function loadSettings() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    for (const key of Object.keys(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = defaultSettings[key];
        }
    }
}

function getSettings() {
    return extension_settings[MODULE_NAME] ?? defaultSettings;
}

function normalizeUpstream(raw) {
    return String(raw || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/chat\/completions$/i, '')
        .replace(/\/(v1|v1beta)$/i, '');
}

function parseHttpUrl(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
        const parsed = new URL(text);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed;
    } catch {
        return null;
    }
}

function getEffectiveSource(generateData) {
    return generateData?.chat_completion_source ?? getOaiSettings().chat_completion_source;
}

function getEffectiveCustomUrl(generateData) {
    return generateData?.custom_url ?? getOaiSettings().custom_url;
}

function isGoldentownEndpoint(customUrl, settings = getSettings()) {
    const parsedCustom = parseHttpUrl(customUrl);
    if (!parsedCustom) return false;

    const host = parsedCustom.hostname.toLowerCase();
    if (GOLDENTOWN_GATEWAY_HOSTS.has(host)) return true;

    const parsedOverride = parseHttpUrl(settings?.upstreamOverride);
    if (parsedOverride && parsedCustom.origin.toLowerCase() === parsedOverride.origin.toLowerCase()) {
        return true;
    }
    return false;
}

/** 上游 base：插件自定义网关（合法 URL）> 默认黄金乡 gw（gw. / llm. 均走 gw 任务网关） */
function resolveUpstream(generateData = null) {
    const s = getSettings();
    const override = normalizeUpstream(s.upstreamOverride);
    if (override && parseHttpUrl(override)) {
        return override;
    }
    const parsedCustom = parseHttpUrl(getEffectiveCustomUrl(generateData));
    if (parsedCustom) {
        const host = parsedCustom.hostname.toLowerCase();
        if (GOLDENTOWN_GATEWAY_HOSTS.has(host)) {
            return DEFAULT_UPSTREAM;
        }
    }
    return DEFAULT_UPSTREAM;
}

function resolveApiKey() {
    const key = getSettings().apiKey?.trim();
    if (key) return key;
    const err = new Error('未设置 API 密钥：请在 Goldentown Tasks 面板填写 sk- 密钥并保存');
    err.fallbackToNative = true;
    throw err;
}

function isNetworkError(err) {
    return err instanceof TypeError || ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']
        .includes(err?.cause?.code);
}

async function withNetRetry(label, fn, settings) {
    let lastErr = null;
    for (let attempt = 1; attempt <= settings.netRetryMax; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof Error && err.statusCode !== undefined) throw err;
            if (!isNetworkError(err)) throw err;
            lastErr = err;
            if (attempt < settings.netRetryMax) {
                const delay = Math.min(settings.netRetryBaseMs * (2 ** (attempt - 1)), 8000);
                console.warn(`[${MODULE_NAME}] ${label} 网络错误（第 ${attempt}/${settings.netRetryMax} 次），${delay / 1000}s 后重试: ${err.message}`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }
    throw Object.assign(
        new Error(`${label}: 连续 ${settings.netRetryMax} 次无法连接网关（${lastErr?.message ?? '网络错误'}）`),
        { statusCode: 502 },
    );
}

const nativeFetch = window.fetch;
let prevFetch = null;
let patchedFetch = null;
let patchActive = false;
let patchInstalled = false;

async function submitTask(upstream, apiKey, body, settings) {
    return withNetRetry('任务提交', () => nativeFetch.call(window, `${upstream}/v1/openai/tasks`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
    }).then(async resp => {
        const text = await resp.text();
        if (!resp.ok) {
            const err = Object.assign(
                new Error(`任务提交失败: ${resp.status} ${text.slice(0, 500)}`),
                { statusCode: resp.status, rawBody: text },
            );
            if (resp.status === 404 || resp.status === 405) {
                err.fallbackToNative = true;
            }
            throw err;
        }
        const data = JSON.parse(text);
        if (!data?.id) throw new Error('任务提交未返回 task_id');
        return data.id;
    }), settings);
}

async function pollTask(upstream, apiKey, taskId, after, settings) {
    return withNetRetry('任务轮询', () => nativeFetch.call(window, `${upstream}/v1/openai/tasks/${encodeURIComponent(taskId)}?after=${after}`, {
        headers: { 'Authorization': `Bearer ${apiKey}` },
    }).then(async resp => {
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw Object.assign(
                new Error(`任务查询失败: ${resp.status} ${text.slice(0, 500)}`),
                { statusCode: resp.status, rawBody: text },
            );
        }
        return resp.json();
    }), settings);
}

async function cancelTask(upstream, apiKey, taskId) {
    try {
        await nativeFetch.call(window, `${upstream}/v1/openai/tasks/${encodeURIComponent(taskId)}/cancel`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiKey}` },
        });
    } catch (err) {
        console.warn(`[${MODULE_NAME}] 取消任务 ${taskId} 失败:`, err.message);
    }
}

function parseYamlScalar(raw) {
    const s = String(raw || '').trim();
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === 'null' || s === '~') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        return s.slice(1, -1);
    }
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
        try { return JSON.parse(s); } catch { /* fallback to string */ }
    }
    return s;
}

function parseSimpleYamlOrJson(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    if (raw.startsWith('{') || raw.startsWith('[')) {
        try { return JSON.parse(raw); } catch { /* fall through */ }
    }
    const lines = raw.split(/\r?\n/).filter(l => {
        const t = l.trim();
        return t && !t.startsWith('#');
    });
    if (!lines.length) return null;
    if (lines.every(l => l.trim().startsWith('- '))) {
        return lines.map(l => parseYamlScalar(l.trim().slice(2)));
    }
    const root = {};
    const stack = [{ indent: -1, target: root }];
    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const indent = line.search(/\S/);
        const trimmed = line.trim();
        while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
            stack.pop();
        }
        const parent = stack[stack.length - 1].target;
        if (trimmed.startsWith('- ') && Array.isArray(parent)) {
            parent.push(parseYamlScalar(trimmed.slice(2)));
            continue;
        }
        const colon = trimmed.indexOf(':');
        if (colon <= 0 || Array.isArray(parent)) continue;
        const key = trimmed.slice(0, colon).trim().replace(/^['"]|['"]$/g, '');
        const rest = trimmed.slice(colon + 1).trim();
        if (rest === '') {
            const nextLine = lines[idx + 1] || '';
            const nextTrim = nextLine.trim();
            const nextIndent = nextLine.search(/\S/);
            const child = (nextIndent > indent && nextTrim.startsWith('- ')) ? [] : {};
            parent[key] = child;
            stack.push({ indent, target: child });
        } else {
            parent[key] = parseYamlScalar(rest);
        }
    }
    return root;
}

function deepMerge(target, source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
    for (const [k, v] of Object.entries(source)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
            deepMerge(target[k], v);
        } else {
            target[k] = v;
        }
    }
    return target;
}

function applyExcludeKeys(target, excludeText) {
    const parsed = parseSimpleYamlOrJson(excludeText);
    const keys = [];
    if (Array.isArray(parsed)) {
        for (const item of parsed) {
            if (typeof item === 'string' && item.trim()) keys.push(item.trim());
        }
    } else if (parsed && typeof parsed === 'object') {
        keys.push(...Object.keys(parsed));
    } else if (typeof excludeText === 'string' && excludeText.trim()) {
        for (const part of excludeText.split(/[\r\n,]+/)) {
            const k = part.trim().replace(/^-\s*/, '');
            if (k) keys.push(k);
        }
    }
    for (const key of keys) {
        delete target[key];
    }
}

function extractOpenAIBody(generateData, settings = getSettings()) {
    const body = {
        messages: generateData.messages,
        model: generateData.model,
        temperature: generateData.temperature,
        frequency_penalty: generateData.frequency_penalty,
        presence_penalty: generateData.presence_penalty,
        top_p: generateData.top_p,
        max_tokens: generateData.max_tokens,
        max_completion_tokens: generateData.max_completion_tokens,
        stream: !!generateData.stream,
        stop: generateData.stop,
        logit_bias: generateData.logit_bias,
        seed: generateData.seed,
        n: generateData.n,
        response_format: generateData.response_format,
        tools: generateData.tools,
        tool_choice: generateData.tool_choice,
    };
    // 与 SillyTavern 原生 CUSTOM 源保持一致：默认不发送 preset 里遗留的 reasoning_effort / verbosity，
    // 防止预设中的 low 等档位在直连 aistudio2api 时压低模型思考深度与出字篇幅；
    // 仅在用户显式勾选「透传思考强度」且非 auto 时才携带。
    if (settings.forwardReasoningEffort) {
        if (generateData.reasoning_effort && generateData.reasoning_effort !== 'auto') {
            body.reasoning_effort = generateData.reasoning_effort;
        }
        if (generateData.verbosity && generateData.verbosity !== 'auto') {
            body.verbosity = generateData.verbosity;
        }
    }
    if (generateData.custom_include_body) {
        const extra = parseSimpleYamlOrJson(generateData.custom_include_body);
        if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            deepMerge(body, extra);
        }
    }
    if (generateData.custom_exclude_body) {
        applyExcludeKeys(body, generateData.custom_exclude_body);
    }
    for (const k of Object.keys(body)) {
        if (body[k] === undefined) delete body[k];
    }
    return body;
}

function shouldIntercept(generateData) {
    const s = getSettings();
    if (!s.enabled) return false;
    if (!generateData || typeof generateData !== 'object' || !generateData.model) return false;
    if (getEffectiveSource(generateData) !== chat_completion_sources.CUSTOM) return false;
    if (!isGoldentownEndpoint(getEffectiveCustomUrl(generateData), s)) return false;
    return true;
}

function envelopeToResponse(env) {
    const status = env.status === 'failed'
        ? (env.status_code ?? 502)
        : (env.status === 'cancelled' ? 499 : 200);
    const body = env.status === 'completed'
        ? JSON.stringify(env.result ?? {})
        : JSON.stringify(env.result ?? { error: { message: env.error ?? `任务 ${env.status}`, code: status } });
    return new Response(body, {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function streamTaskResponse(upstream, apiKey, taskId, settings, signal) {
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
        async start(controller) {
            const deadline = Date.now() + settings.pollMaxMinutes * 60 * 1000;
            let after = 0;
            try {
                let nextDelay = settings.pollIntervalMs;
                while (Date.now() < deadline) {
                    if (signal?.aborted) break;
                    await new Promise(r => setTimeout(r, nextDelay));
                    if (signal?.aborted) break;

                    const env = await pollTask(upstream, apiKey, taskId, after, settings);
                    for (const chunk of (env.chunks ?? [])) {
                        controller.enqueue(encoder.encode(chunk));
                    }
                    after = env.next_after ?? after;

                    if (env.done) {
                        const joined = (env.chunks ?? []).join('');
                        if (env.status === 'failed' && env.error && !joined.includes('"error"')) {
                            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: env.error, code: env.status_code ?? 502 } })}\n\n`));
                        }
                        if (env.status === 'cancelled' && !joined.includes('"error"')) {
                            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: '任务已取消', code: 499 } })}\n\n`));
                        }
                        if (!joined.includes('[DONE]')) {
                            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                        }
                        break;
                    }
                    nextDelay = (env.chunks?.length ?? 0) > 0 ? settings.busyPollIntervalMs : settings.pollIntervalMs;
                }
                if (Date.now() >= deadline && !signal?.aborted) {
                    await cancelTask(upstream, apiKey, taskId);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: `任务 ${taskId} 超时（${settings.pollMaxMinutes} 分钟）`, code: 504 } })}\n\n`));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                }
            } catch (err) {
                try {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: err.message ?? String(err), code: err.statusCode ?? 502 } })}\n\n`));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                } catch {
                    // controller 已关闭
                }
            } finally {
                try { controller.close(); } catch { /* already closed */ }
            }
        },
        cancel() {
            cancelTask(upstream, apiKey, taskId);
        },
    });

    return new Response(stream, {
        status: 200,
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
        },
    });
}

async function runTaskAsResponse(generateData, signal) {
    const settings = getSettings();
    const upstream = resolveUpstream(generateData);
    const apiKey = resolveApiKey();
    const requestBody = extractOpenAIBody(generateData, settings);

    const taskId = await submitTask(upstream, apiKey, requestBody, settings);
    console.info(`[${MODULE_NAME}] 任务已提交: ${taskId} (stream=${requestBody.stream})`);

    if (!requestBody.stream) {
        const deadline = Date.now() + settings.pollMaxMinutes * 60 * 1000;
        let after = 0;
        let env = null;
        while (Date.now() < deadline) {
            if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
            await new Promise(r => setTimeout(r, settings.pollIntervalMs));
            env = await pollTask(upstream, apiKey, taskId, after, settings);
            after = env.next_after ?? after;
            if (env.done) break;
            env = null;
        }
        if (!env) {
            await cancelTask(upstream, apiKey, taskId);
            throw Object.assign(new Error(`任务 ${taskId} 超过 ${settings.pollMaxMinutes} 分钟未完成`), { statusCode: 504 });
        }
        return envelopeToResponse(env);
    }

    return streamTaskResponse(upstream, apiKey, taskId, settings, signal);
}

function installFetchPatch() {
    patchActive = true;
    if (patchInstalled) return;
    prevFetch = window.fetch;
    patchedFetch = async function (input, init) {
        if (patchActive) {
            const url = typeof input === 'string' ? input : input?.url ?? '';
            const method = (init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
            if (url.includes(GENERATE_URL) && method === 'POST' && init?.body) {
                try {
                    const generateData = JSON.parse(init.body);
                    if (shouldIntercept(generateData)) {
                        console.info(`[${MODULE_NAME}] 接管黄金乡生成请求 →`, generateData.model);
                        return await runTaskAsResponse(generateData, init.signal ?? null);
                    }
                } catch (err) {
                    if (err instanceof DOMException && err.name === 'AbortError') throw err;
                    if (!err?.fallbackToNative && err?.statusCode && err.statusCode !== 404 && err.statusCode !== 405) {
                        const body = err.rawBody || JSON.stringify({ error: { message: err.message, code: err.statusCode } });
                        return new Response(body, {
                            status: err.statusCode,
                            headers: { 'Content-Type': 'application/json' },
                        });
                    }
                    console.error(`[${MODULE_NAME}] 接管失败，回退 ST 原生请求:`, err);
                    if (typeof toastr !== 'undefined') {
                        toastr.warning(`Goldentown Tasks 接管失败: ${err.message}`, '已回退直连模式');
                    }
                }
            }
        }
        return prevFetch.call(this, input, init);
    };
    window.fetch = patchedFetch;
    patchInstalled = true;
    console.info(`[${MODULE_NAME}] fetch 拦截已安装（仅接管 Custom 源黄金乡公益站生成请求）`);
}

function uninstallFetchPatch() {
    patchActive = false;
    if (patchInstalled && window.fetch === patchedFetch && prevFetch) {
        window.fetch = prevFetch;
        prevFetch = null;
        patchedFetch = null;
        patchInstalled = false;
    }
}

async function testConnection() {
    const statusEl = $('#goldentown_tasks_status');
    const setStatus = (cls, msg) => {
        statusEl.removeClass('is-ok is-warn is-err').addClass(cls).text(msg);
    };

    let apiKey;
    try {
        apiKey = resolveApiKey();
    } catch (err) {
        setStatus('is-warn', '请先填写并保存 sk- 密钥');
        if (typeof toastr !== 'undefined') toastr.warning(err.message, 'Goldentown Tasks');
        return;
    }

    const upstream = resolveUpstream();
    setStatus('', '正在连接测试...');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
        const resp = await nativeFetch.call(window, `${upstream}/v1/models`, {
            headers: { 'Authorization': `Bearer ${apiKey}` },
            signal: ctrl.signal,
        });
        const text = await resp.text();
        if (!resp.ok) {
            setStatus('is-err', `连接失败 (${resp.status})`);
            if (typeof toastr !== 'undefined') toastr.error(`HTTP ${resp.status}: ${text.slice(0, 200)}`, 'Goldentown Tasks');
            return;
        }
        const data = JSON.parse(text);
        const list = Array.isArray(data?.data) ? data.data : [];
        const ids = list.map(m => m?.id).filter(Boolean);
        if (ids.length === 1 && ids[0] === 'verify-required') {
            setStatus('is-warn', '需先在黄金乡面板完成 Discord 身份组验证');
            if (typeof toastr !== 'undefined') toastr.warning('当前 Key 仅返回 verify-required，请先在黄金乡面板验证身份组', 'Goldentown Tasks');
            return;
        }
        setStatus('is-ok', `已连通（${ids.length} 个可用模型）`);
        if (typeof toastr !== 'undefined') toastr.success(`连接成功：${upstream}，可用模型 ${ids.length} 个`, 'Goldentown Tasks');
    } catch (err) {
        setStatus('is-err', `连接异常: ${err.message}`);
        if (typeof toastr !== 'undefined') toastr.error(`连接失败: ${err.message}`, 'Goldentown Tasks');
    } finally {
        clearTimeout(timer);
    }
}

async function addSettingsPanel() {
    const html = await renderExtensionTemplateAsync(EXTENSION_PATH, 'settings', {});
    $('#extensions_settings2').append(html);

    const s = getSettings();

    $('#goldentown_tasks_enabled').prop('checked', s.enabled).on('change', function () {
        s.enabled = $(this).prop('checked');
        if (s.enabled) {
            installFetchPatch();
        } else {
            uninstallFetchPatch();
        }
        saveSettingsDebounced();
        if (typeof toastr !== 'undefined') {
            toastr.info(s.enabled ? '已开启任务 API 接管' : '已关闭接管，恢复 ST 原生直连', 'Goldentown Tasks');
        }
    });

    const keyInput = $('#goldentown_tasks_key');
    keyInput.val(s.apiKey).on('input', function () {
        s.apiKey = String($(this).val());
        $(this).toggleClass('has-key', Boolean(s.apiKey?.trim()));
    });
    keyInput.toggleClass('has-key', Boolean(s.apiKey?.trim()));

    $('#goldentown_tasks_upstream').val(s.upstreamOverride);

    $('#goldentown_tasks_forward_reasoning')
        .prop('checked', Boolean(s.forwardReasoningEffort))
        .on('change', function () {
            s.forwardReasoningEffort = $(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#goldentown_tasks_key_toggle').on('click', function () {
        const input = $('#goldentown_tasks_key');
        const isPassword = input.attr('type') === 'password';
        input.attr('type', isPassword ? 'text' : 'password');
        $(this).toggleClass('fa-eye fa-eye-slash');
    });

    function bindSaveIcon(selector, onSave) {
        $(selector).on('click', async function () {
            await onSave();
            await saveSettings();
            const icon = $(this);
            icon.addClass('fa-check').removeClass('fa-save');
            setTimeout(() => icon.addClass('fa-save').removeClass('fa-check'), 1500);
        });
    }

    bindSaveIcon('#goldentown_tasks_key_save', async () => {
        s.apiKey = String($('#goldentown_tasks_key').val());
        $('#goldentown_tasks_key').toggleClass('has-key', Boolean(s.apiKey?.trim()));
        if (typeof toastr !== 'undefined') toastr.success('API 密钥已保存', 'Goldentown Tasks');
    });

    bindSaveIcon('#goldentown_tasks_save', async () => {
        s.upstreamOverride = String($('#goldentown_tasks_upstream').val());
        if (typeof toastr !== 'undefined') toastr.success('网关地址已保存', 'Goldentown Tasks');
    });

    $('#goldentown_tasks_test').on('click', testConnection);
}

export async function init() {
    loadSettings();
    await addSettingsPanel();
    if (getSettings().enabled) {
        installFetchPatch();
    }
    console.info(`[${MODULE_NAME}] Goldentown Tasks 扩展已加载`);
}
