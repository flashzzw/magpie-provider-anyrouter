import { PLACEHOLDER_KEY, SITES, accountCapabilities, readAccount } from "./accounts.mjs";
import { MODEL_HINT_HEADER, inferenceHeaders } from "./headers.mjs";
import { protocolOfURL } from "./protocols.mjs";
import { prepareRequest, prepareAnthropicRequest, prepareCodexRequest } from "./request.mjs";
import { loadTextFilter } from "./content-filter.mjs";
import { prepareWholeRequest, restoreStream, WHOLE_RESPONSE_TIMEOUT_MS } from "./model-streaming.mjs";
import { explainResponse, verifyTokenCountResponse } from "./response.mjs";
import { throwIfAborted, trustedURL } from "./safety.mjs";

const MODEL_BASE = `${SITES.top}/v1`;
function requestURL(request, init, headers, account, provider, explicit) {
  const original = trustedURL(request, { model:true });
  const protocol = protocolOfURL(original.href);
  if (protocol === "gemini") {
    // Authenticate from the selected account header, never a gateway key in a
    // query string. Native payloads/paths otherwise remain intact.
    original.pathname = original.pathname.replace(/^\/v1(?:beta)?\//, "/v1beta/").replace(/\/$/, "");
    original.searchParams.delete("key");
    return original.href;
  }
  if (!protocol) return original.href;
  let id = headers.get(MODEL_HINT_HEADER);
  if (!id && typeof init.body === "string" && init.body.length <= 4*1024*1024) {try{id=JSON.parse(init.body).model;}catch{}}
  const entry = Object.entries(explicit.models??{}).find(([name,m])=>name===id||(m.id||name)===id)?.[1];
  const base = entry?.provider?.api || account.apiBase || explicit.api || MODEL_BASE;
  const validBase = trustedURL(base, {base:true});
  const normalized = validBase.href.replace(/\/+$/, "").replace(/\/(?:v1beta)$/, "/v1");
  const root = /\/v1$/.test(normalized)?normalized:`${normalized}/v1`;
  const suffix = original.pathname.match(/\/(?:responses|chat\/completions|messages)\/?$/)?.[0];
  return suffix ? trustedURL(root + suffix + original.search,{model:true}).href : original.href;
}

export function createModelClient({ fetchImpl, now = Date.now, getConfig = () => ({}), option = () => undefined, retryAfterSeconds, streamOff = new Set() } = {}) {
  const enabled = key => option(key) !== false;
  return async function loader(getAuth,provider={}) {
    const initial=readAccount(await getAuth(),provider,now());if(!initial)return{};
    const sameInference = a => a && a.key===initial.key && a.userId===initial.userId && a.apiBase===initial.apiBase && a.loginGeneration===initial.loginGeneration;
    let filterPromise;
    return {apiKey:accountCapabilities(initial).inference?initial.key:PLACEHOLDER_KEY,async fetch(request,init={}) {
      const signal=init.signal??(request instanceof Request?request.signal:undefined);
      throwIfAborted(signal);
      let account;try{account=readAccount(await getAuth(),provider,now());}catch{return localError("anyrouter_invalid_account","账号记录无效，请重新登录",400);}
      if(!account)return localError("anyrouter_missing_account","AnyRouter 账号已移除",401);
      if(account.hasModelKey&&!account.modelKeyEnabled)return pausedKey();
      if(!accountCapabilities(account).inference)return localError("anyrouter_missing_api_key","该账号没有模型 API Key，不能测试模型或对话。请在「PAT 连接」中填写已有的完整模型 Key；PAT 不能代替模型 Key。",400);
      if(!sameInference(account))return localError("anyrouter_account_changed","请求期间账号或模型 Key 已变化，请重新发起",409);
      const incoming=new Headers(request instanceof Request?request.headers:undefined);new Headers(init.headers).forEach((v,k)=>incoming.set(k,v));
      let url;try{url=requestURL(request,init,incoming,account,provider,getConfig());}catch{return localError("anyrouter_untrusted_destination","已阻止向非受信任地址或未知接口发送模型 Key",400);}
      const protocol=protocolOfURL(url), compat=protocol==="anthropic"?enabled("claude-code-compat"):enabled("send-codex-headers");
      const headers=inferenceHeaders(account,incoming,protocol,compat);
      let target=request instanceof Request?new Request(url,request):url;
      let prepared={...init,headers,redirect:"manual",signal};
      try {
        if(protocol==="responses") {
          if(compat)prepared=await prepareCodexRequest(target,prepared);
          const filter=enabled("text-filter")?await (filterPromise??=loadTextFilter()):null;
          prepared=await prepareRequest(target,prepared,{textFilter:filter});
        } else if(protocol==="anthropic"&&compat)prepared=await prepareAnthropicRequest(target,prepared);
      }catch{throwIfAborted(signal);return localError("anyrouter_request_config","请求兼容或本地词表配置无效，未发送请求",400);}
      if(prepared.url){url=prepared.url;target=target instanceof Request?new Request(url,target):url;prepared={...prepared};delete prepared.url;}
      const whole = await prepareWholeRequest({ target, init: prepared, url, protocol,
        modelHint: incoming.get(MODEL_HINT_HEADER), streamOff });
      if (whole?.error) return whole.error;
      if (whole && whole.url !== url) {
        url = whole.url;
        target = target instanceof Request ? new Request(url, target) : url;
      }
      try{trustedURL(url,{model:true});}catch{return localError("anyrouter_untrusted_destination","已阻止非受信任的请求目标",400);}
      throwIfAborted(signal);
      let latest;try{latest=readAccount(await getAuth(),provider,now());}catch{return localError("anyrouter_account_changed","准备期间账号已变化，未发送",409);}
      throwIfAborted(signal);
      if(!sameInference(latest)||!latest.hasModelKey)return localError("anyrouter_account_changed","准备期间账号已变化，未发送",409);
      if(!latest.modelKeyEnabled)return pausedKey();
      const response=await fetchImpl(target,{...prepared,redirect:"manual"});
      const deadline = whole ? performance.now() + WHOLE_RESPONSE_TIMEOUT_MS : 0;
      if(response.status>=300&&response.status<400){void response.body?.cancel().catch(()=>{});return localError("anyrouter_upstream_redirect","模型接口返回重定向，已阻止转发凭据",502);}
      if (protocol === "gemini" && new URL(url).pathname.endsWith(":countTokens")) return verifyTokenCountResponse(response, { signal });
      const diagnosed = enabled("request-diagnostics")
        ? explainResponse(response, { retryAfterSeconds: getConfig().retryAfterSeconds ?? retryAfterSeconds, signal, account, protocol })
        : response;
      if (!whole) return diagnosed;
      const result = await diagnosed;
      return restoreStream(result, { protocol, format: whole.format, signal, timeoutMs: deadline - performance.now() });
    }};
  };
}

function localError(code,message,status){return Response.json({error:{type:"invalid_request_error",code,message}},{status,headers:{"x-magpie-sign-in":"kept"}});}
function pausedKey(){return localError("anyrouter_model_key_paused","该账号的模型 Key 已在 Magpie 暂停。请用账号用量卡片恢复。",409);}

export { requestURL };
