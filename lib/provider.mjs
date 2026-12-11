import { createModelClient, requestURL } from "./model-client.mjs";
import { readFileSync } from "node:fs";
import { createLoginMethods, prompts, accountFromInputs, finishLogin } from "./login-methods.mjs";
import { PROVIDER, SITES, readAccount, credentialSnapshot } from "./accounts.mjs";
import { AccountChangedError, createAccountOperations } from "./account-operations.mjs";
import { createSiteClient } from "./site-client.mjs";
import { MODEL_HINT_HEADER } from "./headers.mjs";
import { modelStreamOff } from "./model-streaming.mjs";
import { createCatalog } from "./catalog.mjs";
import { createModelRegistry } from "./model-registry.mjs";
import { declaredConfigModels } from "./declared-models.mjs";
import { readUsage, quotaRate } from "./usage.mjs";
import { createUsageReads } from "./usage-cache.mjs";
import { redactedMessage, throwIfAborted } from "./safety.mjs";

const SITE = SITES.top, MODEL_BASE = `${SITE}/v1`;
const PAUSE_KEY = "pause-model-key", RESUME_KEY = "resume-model-key";
function modelKeyAction(account) {
  if (account?.mode !== "access-token" || !account.hasModelKey) return;
  return account.modelKeyEnabled
    ? { id: PAUSE_KEY, label: "暂停模型 Key" }
    : { id: RESUME_KEY, label: "恢复模型 Key" };
}
const authOptions = [
  {key:"site-pat-today-spend",label:"查询站点今日消耗",description:"默认开启；需要 usage:read。关闭后仅查询余额和累计消耗。限流时仍立即停止。",default:true},
  {key:"send-codex-headers",label:"发送 Codex 客户端请求头",description:"仅控制 Responses 的客户端请求头和兼容字段；不影响 Claude。",default:true},
  {key:"claude-code-compat",label:"Claude Code 请求兼容",description:"仅控制 Messages 的请求头、beta 参数和 system/metadata；关闭后不注入。",default:true},
  {key:"text-filter",label:"发送前替换本地词表中的文字",description:"仅处理 Responses 可见正文；无词表不替换。",default:true},
  {key:"request-diagnostics",label:"响应错误诊断",description:"只改写尚未产生内容的明确错误；保留部分输出，绝不重试。",default:true},
];

export async function createProvider(input = {}, options = {}, dependencies = {}) {
  const fetchImpl=dependencies.fetchImpl||((...args)=>fetch(...args)), now=dependencies.now||Date.now;
  const timeoutMs=options.siteTimeoutMs??30000, rate=quotaRate(options.quotaPerUnit??500000);
  const site=createSiteClient({fetchImpl,now,timeoutMs});
  const operations=createAccountOperations({site,client:input.client,timeoutMs,now});
  const usageReads=createUsageReads({now,timeoutMs,cooldownMs:site.cooldownMs});
  let explicit={}, lastConfig;
  const enabled = key => input.magpie?.option?.(PROVIDER,key) !== false;
  const loadRegistry=dependencies.loadRegistry||createModelRegistry({fetchImpl,...(options.modelsRegistryPath?{paths:[options.modelsRegistryPath]}:{})});
  const catalog=createCatalog({site,explicit:()=>explicit,compatibility:()=>enabled("send-codex-headers"),fetchImpl,loadRegistry,now});

  const modelClient = createModelClient({ fetchImpl, now, getConfig: () => explicit,
    option: key => input.magpie?.option?.(PROVIDER, key), retryAfterSeconds: options.retryAfterSeconds,
    streamOff: modelStreamOff(options.modelStreaming) });
  const methods = createLoginMethods({ site, now });
  return {
    async config(cfg) {
      cfg.provider??={};
      // A host may call config twice on the object already modified by us. Do
      // not reinterpret plugin defaults as fresh user override declarations.
      if(cfg.provider[PROVIDER]!==lastConfig)explicit=structuredClone(cfg.provider[PROVIDER]??{});
      const p=cfg.provider[PROVIDER]??={name:"AnyRouter",npm:"@ai-sdk/anthropic",api:MODEL_BASE,models:declaredConfigModels()};
      p.api??=MODEL_BASE;p.npm??="@ai-sdk/anthropic";p.models??=declaredConfigModels();lastConfig=p;
    },
    auth:{provider:PROVIDER,methods,icon:`data:image/png;base64,${readFileSync(new URL("../icon.png",import.meta.url)).toString("base64")}`,options:authOptions.map(o=>({...o})),
      loader: modelClient,
      async usage(getAuth,provider={}, {signal}={}) {
        try {
          throwIfAborted(signal);
          const auth=await getAuth(), storedAccount=readAccount(auth,provider,now());
          if(!storedAccount)return{error:"未连接 AnyRouter 账号",windows:[],signIn:"kept"};
          const account = storedAccount;
          const todaySpend = enabled("site-pat-today-spend");
          return await usageReads({auth,account,getAuth,signal,todaySpend},async(signal,onSample)=>{
            if(account.mode==="api-key")return {result:await readUsage(site,account,{quotaPerUnit:rate,now,fetchImpl,signal,todaySpend,onSample}),token:credentialSnapshot(auth)};
            return operations.run("usage",getAuth,provider,signal,async({account,op,persist,check,scope,signal})=>{
              let result=await readUsage(op,account,{quotaPerUnit:rate,now,fetchImpl,signal,todaySpend,onSample});await check();
              try{if(!await persist())result={...result,error:"读取完成，但账号凭据存储不可用或登录已变化，请重新检查",signIn:"kept"};}catch{throwIfAborted(signal);result={...result,error:"读取完成，但账号状态保存失败",signIn:"kept"};}
              const action = input.magpie?.cardActions ? modelKeyAction(account) : undefined;
              return {result: action ? { ...result, actions: [action] } : result,token:scope()};
            });
          });
        }catch(error){throwIfAborted(signal);return{error:redactedMessage(error?.message||"读取账号失败"),windows:[],signIn:"kept"};}
      },
      async action(getAuth, provider = {}, { id, signal } = {}) {
        if (id !== PAUSE_KEY && id !== RESUME_KEY) throw new Error("不支持的模型 Key 操作。");
        return operations.run("model-key", getAuth, provider, signal, async ({ account, persist, signal }) => {
          if (!modelKeyAction(account)) throw new Error("该账号没有可启停的模型 Key。");
          const enabled = id === RESUME_KEY;
          if (account.modelKeyEnabled !== enabled) {
            let saved;
            try { saved = await persist({ modelKeyEnabled: enabled }); }
            catch (error) {
              throwIfAborted(signal);
              if (error instanceof AccountChangedError) throw error;
              throw new Error("模型 Key 状态保存失败。");
            }
            if (!saved) throw new Error("账号已变化或本地存储不可用，模型 Key 状态未保存。");
          }
          return { message: enabled ? "已在 Magpie 恢复模型 Key。" : "已在 Magpie 暂停模型 Key。" };
        });
      }
    },
    provider: { id: PROVIDER, models: (provider, { auth, signal, refresh } = {}) =>
      catalog(provider, readAccount(auth, provider, now()), { signal, refresh }) },
    "chat.headers":async(context,output)=>{
      if(context.model?.providerID!==PROVIDER&&context.provider?.info?.id!==PROVIDER)return;
      output.headers??={};const h=new Headers(output.headers), supplied=new Headers(context.model?.headers);
      const modelId=context.model?.id||context.model?.api?.id;if(modelId)output.headers[MODEL_HINT_HEADER]=modelId;
      if(context.sessionID&&!supplied.has("x-session-id")&&!h.has("x-session-id"))output.headers["x-session-id"]=context.sessionID;
      if(context.sessionID&&context.model?.api?.npm==="@ai-sdk/anthropic"&&!supplied.has("x-claude-code-session-id")&&!h.has("x-claude-code-session-id"))output.headers["x-claude-code-session-id"]=context.sessionID;
    }
  };
}
export const _internal={prompts,accountFromInputs,finishLogin,requestURL};
