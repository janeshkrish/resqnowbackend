import {getResolvedDatabaseOptions} from '../db.js';
import {createAnalyticsPool} from './appAnalyticsDatabase.js';
import {createAppAnalyticsWriteQueue} from './appAnalyticsWriteQueue.js';
import * as store from './appAnalyticsStore.js';
import {createAppAnalyticsSchema} from './appAnalyticsSchema.js';
// On unless it is switched off. It used to be off unless switched on, and it was released that way: the page could
// only ever say "disabled". Reports still need each person's consent in the app. Tests switch it on explicitly.
const switchedOn=value=>value==='true'||(value!=='false'&&process.env.NODE_ENV!=='test');
export const appAnalyticsEnabled=()=>switchedOn(process.env.APP_ANALYTICS_ENABLED);
export const appAnalyticsRetentionEnabled=()=>switchedOn(process.env.APP_ANALYTICS_RETENTION_ENABLED);
let dedicated;
async function getDedicatedPool(){if(!dedicated)dedicated=getResolvedDatabaseOptions().then(createAnalyticsPool).catch(e=>{dedicated=null;throw e;});return dedicated;}
const alwaysReady={state:'ready',prepare:async()=>true};
export function createAppAnalyticsService({getPool=getDedicatedPool,now=Date.now,queue=createAppAnalyticsWriteQueue(),readQueue=createAppAnalyticsWriteQueue({maxPending:50,timeoutMs:10000}),schema=alwaysReady}={}){
 const result={health:queue.health,prepare:()=>schema.prepare(),storage:()=>schema.state};
 // Waited for outside the queue: creating the tables takes longer than a report may, and is not a report that was lost.
 const when=async run=>{if(!await schema.prepare())throw Object.assign(Error('App analytics temporarily unavailable'),{status:503});return run();};
 for(const key of ['registerInstallation','touchInstallation','linkInstallationAccount'])result[key]=args=>when(()=>queue.submit(async()=>store[key]({...args,pool:await getPool(),now:now()})));
 // Withdrawing consent must work whatever else does not.
 result.withdrawInstallation=args=>queue.submit(async()=>store.withdrawInstallation({...args,pool:await getPool(),now:now()}));
 // An admin reading the page never uses up, or is turned away by, what the apps' reports are allowed.
 for(const key of ['getInstallSummary','listInstallations'])result[key]=args=>when(()=>readQueue.submit(async()=>store[key]({...args,pool:await getPool(),now:now()})));
 result.enqueueDownload=args=>{if(appAnalyticsEnabled())void when(()=>{queue.enqueue(async()=>store.recordDownloadSession({...args,pool:await getPool(),now:now()}));}).catch(()=>{});};
 result.purge=async()=>{if(!await schema.prepare())return;return queue.submit(async()=>{const pool=await getPool(),start=Date.now();let deleted;do{deleted=await store.purgeDownloadSessions({pool,now:now()});}while(deleted===1000&&Date.now()-start<1000);});};
 return result;
}
export const appAnalyticsService=createAppAnalyticsService({schema:createAppAnalyticsSchema()});
// Independent of collection's kill switch: retention can continue during rollback.
export function startAppAnalyticsMaintenance({service=appAnalyticsService,enabled=appAnalyticsRetentionEnabled}={}){
 let inFlight=false;
 async function runNow(){if(!enabled()||inFlight)return;inFlight=true;try{await service.purge();}catch{/* queue health exposes failure without identifiers */}finally{inFlight=false;}}
 const timer=setInterval(()=>void runNow(),60000);timer.unref?.();return {runNow,stop:()=>clearInterval(timer)};
}
