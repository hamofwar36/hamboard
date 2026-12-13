import assert from "node:assert/strict";
import vm from "node:vm";
import {readFile} from "node:fs/promises";
import {createHash,webcrypto} from "node:crypto";
import {createRequire} from "node:module";

// Runs the real mobile app (index.html + mobile-app.js + engine) in jsdom against an in-memory
// Drive that a simulated Windows PC also writes to. Storage is swapped for in-memory adapters.
const require=createRequire(new URL("../../window/package.json",import.meta.url));
const {JSDOM}=require("jsdom");
const root=new URL("../",import.meta.url),shared=new URL("../window/web/shared/",root),mobile=new URL("web/mobile/",root);
const read=url=>readFile(url,"utf8");
const sha=value=>createHash("sha256").update(typeof value==="string"?value:Buffer.from(value)).digest("hex");
const clone=value=>structuredClone(value);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,label,timeout=8000){const start=Date.now();while(Date.now()-start<timeout){if(await predicate())return;await sleep(50)}throw new Error(`timeout: ${label}`)}

const html=await read(new URL("index.html",mobile));
const dom=new JSDOM(html,{url:"http://localhost/mobile/",runScripts:"outside-only",pretendToBeVisual:true});
const {window}=dom;
Object.defineProperty(window,"crypto",{value:webcrypto});
window.structuredClone=structuredClone;window.scrollTo=()=>{};window.TextEncoder=TextEncoder;window.TextDecoder=TextDecoder;
window.HTMLElement.prototype.scrollTo=function(){};
let clockOffset=0;const realNow=window.Date.now.bind(window.Date);window.Date.now=()=>realNow()+clockOffset;
for(const file of [new URL("sync-state-model.js",shared),new URL("project-repository.js",shared),new URL("cloud-payload.js",shared),new URL("sync-coordination.js",shared),new URL("mobile-sync-engine.js",mobile)])window.eval(await read(file));
const model=window.HamboardSyncStateModel,coord=window.HamboardSyncCoordination;

// In-memory storage in place of IndexedDB.
const repoCore=window.HamboardProjectRepository,memoryCore=repoCore.createMemoryStateStorage({schemaVersion:1,projects:[],notes:[]});let writeHook=null;
const memoryState={read:()=>memoryCore.read(),write:(next,options)=>writeHook?writeHook(next,options):memoryCore.write(next,options)};
window.HamboardProjectRepository=Object.freeze({...repoCore,createIndexedDbStateStorage:()=>memoryState});
const engineCore=window.HamboardMobileSyncEngine,metaStore=engineCore.createMemoryMetaStore(null);
window.HamboardMobileSyncEngine=Object.freeze({...engineCore,createIndexedDbMetaStore:()=>metaStore});
const assets=new Map();let failAssetCheck=false;
window.HamboardMobileAssetRepository=Object.freeze({collectStateAssetIds:()=>[],createMobileAssetUploader:()=>({uploadReferenced:async()=>{},markCommitted:async()=>{},verifyRecent:async()=>{}}),createIndexedDbAssetRepository:()=>({get:async id=>assets.get(id)||null,put:async record=>{assets.set(record.id,record)},putMany:async rows=>{for(const row of rows)assets.set(row.id,row)},missing:async ids=>{if(failAssetCheck)throw new Error("simulated-network-drop");return ids.filter(id=>!assets.has(id))}})});

// Fake Drive shared by the phone and the simulated PC.
const files=new Map(),backupEntries=[];let seq=0;
const drive={
  connected:true,
  status(){return {configured:true,connected:this.connected,authorized:true,checking:false}},
  async reconnectSilently(){return this.status()},async checkSession(){return this.status()},async requestAccessToken(){return this.status()},
  async listSyncTopology(){return {objects:[...files.values()].map(f=>({...f.meta})).filter(m=>["commit","checkpoint","lease"].includes(m.syncType)),truncated:false}},
  async listSyncObjects(){return this.listSyncTopology()},async listSyncRestoreSource(){return null},async listBackups(){return {backups:backupEntries,truncated:false}},
  async getBackupManifest(){return {formatVersion:2,state:{schemaVersion:1,projects:[],notes:[{id:"old",title:"오래된 백업 노트",content:"<p>백업</p>"}]}}},async listSyncAssetDescriptors(){return []},
  async getSyncValue(object){const file=files.get(object.remoteObjectId);if(!file)throw new Error("google-drive-http-404");return clone(file.value)},
  async put(objectKey,value,meta){const id=`f${++seq}`,content=JSON.stringify(value);files.set(id,{value:clone(value),meta:{remoteObjectId:id,objectKey,contentSha256:sha(content),byteSize:content.length,createdAtMs:String(window.Date.now()),expiresAtMs:"0",baseRevision:"",revision:"",deviceId:"",displayName:"",clientProfile:"",...meta}});return {...files.get(id).meta}},
  async putSyncText({objectKey,content,syncMetadata}){return this.put(objectKey,JSON.parse(content),syncMetadata)},
  async putSyncValue({objectKey,value,syncMetadata}){return this.put(objectKey,value,syncMetadata)},
  async deleteSyncObject(object){files.delete(object.remoteObjectId);return {deleted:true}},
  async sha256Hex(bytes){return sha(bytes)},
  async disconnect(){this.connected=false;return this.status()},configuredAuthBaseUrl:()=>"https://auth.test"
};
window.HamboardMobileGoogleDrive=Object.freeze(drive);

let pcState={schemaVersion:1,projects:[],notes:[],folders:[],storyTemplates:[{id:"tpl"}],tagLibrary:[],favorites:[],settings:{theme:"cotton-candy",mode:"light"}},pcBase="",pcPresence=null;
const pc={
  async commit(changes){const revision=`rev-pc-${++seq}`,commit={format:"hamboard-sync-commit",formatVersion:1,stateSchemaVersion:1,revision,baseRevision:pcBase,deviceId:"device-pc",clientProfile:"desktop",createdAtMs:window.Date.now(),imageQuality:"balanced",changes:changes.map(c=>({...c,payloadSha256:c.operation==="upsert"?sha(JSON.stringify(c.payload)):null}))};pcState=model.applyCommitToCanonical(pcState,commit);await drive.put(`sync/commits/${revision}.json`,commit,{syncType:"commit",revision,baseRevision:pcBase,deviceId:"device-pc",clientProfile:"desktop"});pcBase=revision},
  async pull(){const commits=[...files.values()].map(f=>f.meta).filter(m=>m.syncType==="commit"),byBase=new Map(commits.map(m=>[m.baseRevision,m]));let next=byBase.get(pcBase),count=0;while(next){const commit=clone(files.get(next.remoteObjectId).value);pcState=model.applyCommitToCanonical(pcState,commit);pcBase=commit.revision;count++;next=byBase.get(pcBase)}return count},
  async startEditing(documentKey=""){if(pcPresence)await drive.deleteSyncObject(pcPresence);const record=coord.presenceRecord({deviceId:"device-pc",displayName:"Windows PC",clientProfile:"desktop",sessionStartedAtMs:window.Date.now(),expiresAtMs:window.Date.now()+coord.PRESENCE_TTL_MS,documentKey});pcPresence=await drive.putSyncText(record)},
  async stopEditing(){if(pcPresence)await drive.deleteSyncObject(pcPresence);pcPresence=null}
};
await pc.commit([{entityType:"note",entityId:"n1",operation:"upsert",payload:{id:"n1",title:"PC 노트",content:"<p>처음</p>",updatedAt:"2026-01-01T00:00:00.000Z"}},{entityType:"project",entityId:"p1",operation:"upsert",payload:{id:"p1",title:"PC 작품",kind:"short",stageDefs:[],stages:{}}}]);

window.lucide={createIcons(){}};
const runtimeErrors=[];window.addEventListener("error",event=>runtimeErrors.push(String(event.error?.stack||event.message)));window.addEventListener("unhandledrejection",event=>runtimeErrors.push(String(event.reason?.stack||event.reason)));const consoleError=window.console.error;window.console.error=(...args)=>{runtimeErrors.push(args.map(String).join(" "));consoleError.apply(window.console,args)};
window.eval(await read(new URL("mobile-app.js",mobile)));
const app=window.HamboardMobileApp,doc=window.document;
const checks=[];async function check(name,run){await run();checks.push(name);console.log("  PASS",name)}
const setHidden=value=>{Object.defineProperty(doc,"hidden",{value,configurable:true});Object.defineProperty(doc,"visibilityState",{value:value?"hidden":"visible",configurable:true});doc.dispatchEvent(new window.Event("visibilitychange"))};

const mapSeed={id:"phone-map",title:"터치 QA",layoutMode:"free",snapEnabled:false,nodes:[{id:"a",type:"block",title:"첫 노드",text:"내용",x:120,y:110,w:220,h:130,freeLayout:{x:120,y:110,w:220,h:130},tags:["기존"],memos:[{id:"memo-a",text:"기존 메모"}],desktopOnly:{keep:true}},{id:"b",type:"note",title:"두 번째",text:"",x:410,y:110,w:220,h:130,freeLayout:{x:410,y:110,w:220,h:130}},{id:"linked",type:"block",title:"연결 블록",x:120,y:300,w:220,h:130,source:{projectId:"source-project",episodeId:null,stageId:"stage",path:["parent","child"]}}],groups:[{id:"g",title:"그룹",x:90,y:70,w:570,h:420,freeLayout:{x:90,y:70,w:570,h:420}}],edges:[{id:"edge",from:"g",to:"b",label:"그룹 연결",color:"#ff0000"}],viewport:{x:40,y:40,zoom:1},desktopOnly:{preserved:true}};
await until(()=>app.syncStatus()?.linked,"link");
await pc.commit([{entityType:"mindmap",entityId:"phone-map",operation:"upsert",payload:mapSeed},{entityType:"project",entityId:"source-project",operation:"upsert",payload:{id:"source-project",title:"원본",kind:"short",stageDefs:[{id:"stage",name:"파트"}],stages:{stage:[{id:"parent",type:"detail",title:"상위",children:[{id:"child",type:"detail",title:"하위 원본",summary:"원본 내용",notes:"",tags:["원본 태그"],children:[]}]}]}}}]);
await until(async()=>{await app.syncNow("seed-map");return app.snapshot().mindmaps?.some(row=>row.id==="phone-map")},"map loaded");app.openDocument("mindmap","phone-map");
const surface=doc.querySelector("#mindmapReaderScroll");surface.getBoundingClientRect=()=>({left:0,top:0,width:360,height:480});
await sleep(40);doc.querySelector('[data-mm-action="fit"]').click();
const getMap=()=>app.snapshot().mindmaps.find(row=>row.id==="phone-map");
const box=id=>doc.querySelector(`[data-mm-id="${id}"]`);
const action=name=>doc.querySelector(`[data-mm-action="${name}"]`);
const currentView=()=>{const values=doc.querySelector("#mindmapReaderCanvas").style.transform.match(/translate\(([-\d.]+)px,([-\d.]+)px\) scale\(([-\d.]+)\)/);return {x:Number(values[1]),y:Number(values[2]),z:Number(values[3])}};
function pointer(target,type,x,y,id=1){const event=new window.Event(type,{bubbles:true,cancelable:true});Object.assign(event,{clientX:x,clientY:y,pointerId:id,button:0});target.dispatchEvent(event)}
function point(id){const item=getMap().nodes.concat(getMap().groups).find(row=>row.id===id),v=currentView();return {x:v.x+(item.x+35)*v.z,y:v.y+(item.y+35)*v.z}}
function tap(id){const p=point(id);pointer(box(id),"pointerdown",p.x,p.y);pointer(surface,"pointerup",p.x,p.y)}
function drag(id,dx,dy,finish="pointerup",target=null){const p=point(id);pointer(target||box(id),"pointerdown",p.x,p.y);pointer(surface,"pointermove",p.x+dx,p.y+dy);pointer(surface,finish,p.x+dx,p.y+dy)}
const waitSaved=()=>until(()=>!action("layout").disabled,"save finished");
await check("browsing drags a node to pan without changing any document or geometry",async()=>{
 const before=JSON.stringify(getMap()),v=currentView();drag("a",30,45);assert.equal(JSON.stringify(getMap()),before);assert.ok(Math.abs(currentView().x-v.x-30)<1e-9);assert.ok(Math.abs(currentView().y-v.y-45)<1e-9);assert.equal(action("layout").getAttribute("aria-pressed"),"false")
});
await check("pinch zoom over nodes never changes layout",async()=>{
 const before=JSON.stringify(getMap()),v=currentView();pointer(box("a"),"pointerdown",100,150,1);pointer(box("b"),"pointerdown",200,150,2);pointer(surface,"pointermove",250,150,2);pointer(surface,"pointerup",100,150,1);pointer(surface,"pointerup",250,150,2);assert.ok(currentView().z>v.z);assert.equal(JSON.stringify(getMap()),before)
});
await check("group endpoints and edge labels render; node taps select without opening a keyboard",async()=>{
 assert.equal(doc.querySelectorAll("#mindmapReaderEdges .mindmap-readonly-edge").length,1);assert.equal(doc.querySelector("#mindmapReaderEdges text").textContent,"그룹 연결");tap("a");assert.ok(action("edit"));assert.equal(doc.querySelector(".mm-panel"),null)
});
await check("a completed layout drag persists freeLayout and preserves desktop fields",async()=>{
 action("layout").click();const before=getMap().nodes[0],v=currentView();drag("a",42,28);await waitSaved();const after=getMap().nodes[0];assert.equal(after.x,Math.round(before.x+42/v.z));assert.equal(after.y,Math.round(before.y+28/v.z));assert.deepEqual(after.freeLayout,{x:after.x,y:after.y,w:after.w,h:after.h});assert.deepEqual(after.desktopOnly,{keep:true});assert.deepEqual(getMap().desktopOnly,{preserved:true})
});
await check("pointer cancellation and a second finger cancel a node drag without a write",async()=>{
 const before=JSON.stringify(getMap());drag("a",40,40,"pointercancel");assert.equal(JSON.stringify(getMap()),before);const p=point("a");pointer(box("a"),"pointerdown",p.x,p.y,1);pointer(surface,"pointermove",p.x+40,p.y,1);pointer(surface,"pointerdown",200,150,2);pointer(surface,"pointermove",220,150,2);pointer(surface,"pointerup",p.x+40,p.y,1);pointer(surface,"pointerup",220,150,2);assert.equal(JSON.stringify(getMap()),before)
});
await check("group moves carry contained nodes and update both free geometry records",async()=>{
 const before=getMap(),v=currentView();drag("g",20,25);await waitSaved();const after=getMap(),dx=after.groups[0].x-before.groups[0].x,dy=after.groups[0].y-before.groups[0].y;assert.equal(dx,Math.round(20/v.z));assert.equal(dy,Math.round(25/v.z));assert.equal(after.nodes[1].x,before.nodes[1].x+dx);assert.equal(after.nodes[1].freeLayout.x,after.nodes[1].x)
});
await check("resize requires its explicit tool and large handle",async()=>{
 tap("b");assert.equal(doc.querySelector("[data-mm-resize]"),null);action("resize").click();const handle=doc.querySelector("[data-mm-resize]"),before=getMap().nodes[1];assert.ok(handle);drag("b",40,30,"pointerup",handle);await waitSaved();const after=getMap().nodes[1];assert.ok(after.w>before.w);assert.equal(after.freeLayout.w,after.w)
});
await check("tap-to-connect allows a node/group connection, forbids duplicate connections",async()=>{
 tap("a");action("connect").click();tap("g");await waitSaved();assert.equal(getMap().edges.length,2);tap("a");action("connect").click();tap("g");await waitSaved();assert.equal(getMap().edges.length,2)
});
await check("undo restores a completed connection without changing unrelated desktop data",async()=>{
 action("undo").click();await waitSaved();await sleep(20);assert.equal(getMap().edges.length,1);assert.deepEqual(getMap().desktopOnly,{preserved:true})
});
await check("content edit is full-screen and preserves position and viewport",async()=>{
 action("layout").click();tap("a");const v=currentView(),before=getMap().nodes[0];action("edit").click();const panel=doc.querySelector(".mm-panel");assert.equal(panel.getAttribute("role"),"dialog");panel.querySelector("input").value="폰에서 편집";panel.querySelector("textarea").value="스마트폰 내용";[...panel.querySelectorAll("button")].find(button=>button.textContent==="저장").click();await until(()=>!doc.querySelector(".mm-panel"),"content saved");const after=getMap().nodes[0];assert.equal(after.title,"폰에서 편집");assert.equal(after.text,"스마트폰 내용");assert.equal(after.x,before.x);assert.deepEqual(currentView(),v);assert.deepEqual(after.tags,["기존"]);assert.equal(after.memos[0].id,"memo-a")
});
await check("linked nested blocks use the existing editor and return to the same map view",async()=>{
 tap("linked");const v=currentView();action("edit").click();assert.equal(doc.querySelector("#projectBlockEditorScreen").hidden,false);assert.equal(doc.querySelector("#blockEditorTitle").value,"하위 원본");const input=doc.querySelector("#blockEditorTitle");input.value="하위 원본 수정";input.dispatchEvent(new window.Event("input",{bubbles:true}));doc.querySelector("#mobileBack").click();await until(()=>!doc.querySelector("#mindmapReaderScreen").hidden,"back to map");assert.equal(app.snapshot().projects.find(row=>row.id==="source-project").stages.stage[0].children[0].title,"하위 원본 수정");assert.deepEqual(currentView(),v);assert.match(box("linked").textContent,/하위 원본 수정/)
});
await check("a remote document lock refuses layout writes and restores the preview",async()=>{
 await pc.pull();await pc.startEditing("mindmap:phone-map");await app.syncNow("lock-map");const before=JSON.stringify(getMap());action("layout").click();drag("b",50,40);await waitSaved();assert.equal(JSON.stringify(getMap()),before);assert.match(doc.querySelector("#mmStatus").textContent,/다른 기기/);await pc.stopEditing();await app.syncNow("unlock-map")
});
await check("a concurrent edit during a drag is preserved instead of overwritten",async()=>{
 const p=point("b");pointer(box("b"),"pointerdown",p.x,p.y);pointer(surface,"pointermove",p.x+40,p.y);const state=app.snapshot();state.mindmaps.find(row=>row.id==="phone-map").subtitle="동시 변경";await app.repository.replaceState(state);pointer(surface,"pointerup",p.x+40,p.y);await waitSaved();assert.equal(getMap().subtitle,"동시 변경");assert.match(doc.querySelector("#mmStatus").textContent,/데이터가 바뀌었습니다/)
});
await check("undo after a new edit preserves intervening changes from another writer",async()=>{
 const subtitle=getMap().subtitle;drag("b",35,20);await waitSaved();action("undo").click();await waitSaved();await sleep(20);assert.equal(getMap().subtitle,subtitle);assert.equal(action("undo").disabled,true)
});
await check("group duplication copies contained nodes and internal edges with fresh ids",async()=>{
 tap("g");const before=getMap();action("menu").click();[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="복제").click();await until(()=>getMap().groups.length===2,"group copied");await until(()=>!doc.querySelector(".mm-panel"),"menu closed");const map=getMap();assert.ok(map.nodes.length>before.nodes.length);assert.ok(map.edges.length>before.edges.length);assert.equal(new Set([...map.nodes,...map.groups].map(row=>row.id)).size,map.nodes.length+map.groups.length);const copy=map.groups[1];assert.equal(copy.freeLayout.x,before.groups[0].freeLayout.x+30);action("undo").click();await waitSaved();await sleep(20);assert.equal(getMap().groups.length,1);assert.equal(getMap().nodes.length,before.nodes.length)
});
await check("edge name and color edit persists through the selected-node menu",async()=>{
 tap("g");action("menu").click();doc.querySelector("[data-mm-edge=edge]").click();const inputs=doc.querySelectorAll(".mm-field input");inputs[0].value="새 연결 이름";inputs[1].value="#123456";[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="저장").click();await until(()=>!doc.querySelector(".mm-panel"),"edge saved");assert.equal(getMap().edges[0].label,"새 연결 이름");assert.equal(getMap().edges[0].color,"#123456");assert.equal(doc.querySelector("#mindmapReaderEdges text").textContent,"새 연결 이름")
});
await check("grid reordering keeps grid mode, free positions, and can move a node into a group",async()=>{
 const state=app.snapshot(),map=state.mindmaps.find(row=>row.id==="phone-map");map.layoutMode="grid";map.sortColumns=2;map.nodes.forEach((node,index)=>node.gridLayout={x:138+index*264,y:600,w:240,h:130,order:index,groupId:null});map.groups[0].gridLayout={...map.groups[0],order:3};map.groups[0].x=120;map.groups[0].y=70;map.groups[0].w=540;map.groups[0].h=420;await app.repository.replaceState(state);app.openDocument("mindmap","phone-map");const before=clone(getMap().nodes[1].freeLayout),v=currentView(),p=point("b"),target={x:v.x+180*v.z,y:v.y+180*v.z};pointer(box("b"),"pointerdown",p.x,p.y);pointer(surface,"pointermove",target.x,target.y);assert.ok(doc.querySelector(".mm-insertion"));pointer(surface,"pointerup",target.x,target.y);await waitSaved();assert.equal(getMap().layoutMode,"grid");assert.equal(getMap().nodes[1].gridLayout.groupId,"g");assert.deepEqual(getMap().nodes[1].freeLayout,before)
});
await check("leaving and reopening a map resets layout mode to locked browsing",async()=>{
 app.openLibrary();app.openDocument("mindmap","phone-map");assert.equal(action("layout").getAttribute("aria-pressed"),"false")
});
await check("new nodes are added through the guarded repository and position adjustment explicitly enables layout",async()=>{
 action("add").click();[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="메모").click();await until(()=>getMap().nodes.length===4,"node added");await until(()=>doc.querySelector(".mm-panel")?.textContent.includes("위치 조정"),"position prompt");assert.equal(action("layout").getAttribute("aria-pressed"),"false");[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="위치 조정").click();assert.equal(action("layout").getAttribute("aria-pressed"),"true");assert.equal(getMap().nodes[3].type,"note");assert.ok(getMap().nodes[3].freeLayout)
});
await check("editing local memo text updates its HTML while preserving memo ids and tags",async()=>{
 action("layout").click();tap("a");action("edit").click();const areas=doc.querySelectorAll(".mm-field textarea");areas[1].value="새 메모 <내용>";[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="저장").click();await until(()=>!doc.querySelector(".mm-panel"),"local memo saved");const node=getMap().nodes.find(row=>row.id==="a");assert.equal(node.memos[0].id,"memo-a");assert.match(node.memos[0].textHtml,/&lt;내용&gt;/);assert.deepEqual(node.tags,["기존"])
});
await check("editing a linked memo writes its original owner and escapes plain text HTML",async()=>{
 const state=app.snapshot(),project=state.projects.find(row=>row.id==="source-project");project.memos=[{id:"source-memo",text:"원본 메모",textHtml:"<p>원본 메모</p>",extra:"keep"}];const map=state.mindmaps.find(row=>row.id==="phone-map");map.nodes.push({id:"memo-link",type:"memo",title:"원본 메모",text:"원본 메모",x:800,y:100,w:220,h:130,source:{projectId:"source-project",memoId:"source-memo",tool:"references"}});await app.repository.replaceState(state);app.openDocument("mindmap","phone-map");tap("memo-link");action("edit").click();doc.querySelector(".mm-field textarea").value="폰에서 <수정>";[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="저장").click();await until(()=>!doc.querySelector(".mm-panel"),"source memo saved");const memo=app.snapshot().projects.find(row=>row.id==="source-project").memos[0];assert.equal(memo.text,"폰에서 <수정>");assert.match(memo.textHtml,/&lt;수정&gt;/);assert.equal(memo.extra,"keep");assert.equal(getMap().nodes.find(row=>row.id==="memo-link").text,memo.text)
});
await check("hierarchical import retains the nested block source path instead of copying the original block",async()=>{
 const count=getMap().nodes.length,project=JSON.stringify(app.snapshot().projects.find(row=>row.id==="source-project"));action("add").click();const choose=label=>[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent===label).click();choose("기존 작품·노트에서 가져오기");choose("작품 · 원본");choose("파트 · 파트");choose("하위 블록 · 상위");choose("블록 · 하위 원본 수정");await until(()=>getMap().nodes.length===count+1,"imported nested block");assert.deepEqual(getMap().nodes.at(-1).source.path,["parent","child"]);assert.equal(JSON.stringify(app.snapshot().projects.find(row=>row.id==="source-project")),project);doc.querySelector(".mm-panel-head button").click()
});
await check("resource images use the existing id schema and create independent owned asset copies",async()=>{
 window.URL.createObjectURL=()=>"blob:qa-image";window.URL.revokeObjectURL=()=>{};const original={id:"resource-image",blob:new Blob(["image bytes"],{type:"image/png"}),mimeType:"image/png",contentSha256:sha("image bytes"),width:200,height:100};assets.set(original.id,original);
 const state=app.snapshot(),project=state.projects.find(row=>row.id==="source-project");project.resources=[{id:"resource-image",type:"image/png",name:"원본 이미지"}];await app.repository.replaceState(state);app.openDocument("mindmap","phone-map");const count=getMap().nodes.length;action("add").click();const choose=label=>[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent===label).click();choose("기존 작품·노트에서 가져오기");choose("작품 · 원본");choose("이미지 · 원본 이미지");await until(()=>getMap().nodes.length===count+1,"source image copied");const node=getMap().nodes.at(-1);assert.equal(node.type,"image");assert.notEqual(node.assetId,original.id);assert.equal(node.assetOwned,true);assert.equal(node.source.resourceId,original.id);assert.equal(assets.get(node.assetId).ownerId,"mindmap:phone-map");assert.equal(await assets.get(node.assetId).blob.text(),"image bytes");doc.querySelector(".mm-panel-head button").click()
});
await check("duplicating an owned image clones its asset instead of sharing a deletable owned id",async()=>{
 const image=getMap().nodes.at(-1),count=getMap().nodes.length;tap(image.id);action("menu").click();[...doc.querySelectorAll(".mm-panel button")].find(button=>button.textContent==="복제").click();await until(()=>getMap().nodes.length===count+1,"image duplicate");const duplicate=getMap().nodes.at(-1);assert.notEqual(duplicate.assetId,image.assetId);assert.equal(duplicate.assetOwned,true);assert.equal(assets.get(duplicate.assetId).uploadState,"pending");assert.ok(assets.has(image.assetId))
});
const resetView=async()=>{doc.querySelector(".mm-panel .mm-panel-head button")?.click();if(action("layout").getAttribute("aria-pressed")==="true")action("layout").click();await sleep(20)};
const gridPx=name=>Number.parseFloat(surface.style.getPropertyValue(name));
await check("zoom reaches 10% so fit can frame wide maps, and the dot grid keeps a readable spacing at every zoom",async()=>{
 await resetView();const before=JSON.stringify(getMap());for(let i=0;i<30;i++)action("zoom-out").click();assert.ok(Math.abs(currentView().z-.1)<1e-9,`min zoom ${currentView().z}`);
 for(const z of [.1,.13,.25,.5,.75,1,1.4,2,2.5]){app.openDocument("mindmap","phone-map");const v=currentView();doc.querySelector("#mindmapReaderCanvas");for(let i=0;i<40;i++)action("zoom-out").click();let guard=0;while(currentView().z<z-1e-9&&guard++<60)action("zoom-in").click();const size=gridPx("--mm-grid-size");assert.ok(size>=18&&size<36,`grid ${size}px at ${currentView().z}`)}
 for(let i=0;i<30;i++)action("zoom-in").click();assert.ok(Math.abs(currentView().z-2.5)<1e-9);assert.ok(doc.querySelector("#mmZoomChip").textContent==="250%");assert.equal(JSON.stringify(getMap()),before)
});
await check("the dot grid moves with the map while panning",async()=>{
 await resetView();const x0=gridPx("--mm-grid-x"),y0=gridPx("--mm-grid-y");pointer(surface,"pointerdown",300,400);pointer(surface,"pointermove",337,421);pointer(surface,"pointerup",337,421);await sleep(20);
 assert.ok(Math.abs(gridPx("--mm-grid-x")-x0-37)<1e-6&&Math.abs(gridPx("--mm-grid-y")-y0-21)<1e-6)
});
await check("selecting a node highlights its connections without rebuilding nodes or reloading images",async()=>{
 await resetView();doc.querySelector('[data-mm-action="fit"]').click();const nodeBox=box("b");tap("b");assert.equal(box("b"),nodeBox,"node element reused");assert.ok(nodeBox.classList.contains("mm-selected"));
 const edge=doc.querySelector('#mindmapReaderEdges .mindmap-readonly-edge[data-mm-to="b"]');assert.ok(edge.classList.contains("mm-active"));tap("a");assert.ok(!edge.classList.contains("mm-active"));assert.ok(!box("b").classList.contains("mm-selected"))
});
await check("double tap on empty space zooms in there and never edits the document",async()=>{
 await resetView();doc.querySelector('[data-mm-action="fit"]').click();await sleep(20);const before=JSON.stringify(getMap()),v=currentView(),tapAt=(x,y)=>{pointer(surface,"pointerdown",x,y);pointer(surface,"pointerup",x,y)};
 tapAt(50,60);tapAt(52,61);await sleep(320);const after=currentView();assert.ok(Math.abs(after.z-Math.min(2.5,v.z*2))<1e-6,`zoom ${v.z} -> ${after.z}`);
 assert.ok(Math.abs((52-after.x)/after.z-(52-v.x)/v.z)<1e-6&&Math.abs((61-after.y)/after.z-(61-v.y)/v.z)<1e-6,"point under the finger stays put");assert.equal(JSON.stringify(getMap()),before)
});
await check("mobile grid edits keep the exact geometry Windows computes when reopening the map",async()=>{
 const html=await read(new URL("index.html",new URL("../window/web/",root))),names=["mindmapSortedFreeRect","mindmapSortedNodeGroupId","mindmapSortedAssignScope","mindmapSortedScopeSort","mindmapNodeById","mindmapGroupById","ensureMindmapSortedMeta","mindmapSortedTopItems","mindmapSortedGroupNodes","mindmapSortedNodeSpan","mindmapSortedMetrics","mindmapSortedPlaceNodes","mindmapSortedLayout"];
 const code=names.map(name=>{const start=html.indexOf(`function ${name}(`);assert.ok(start>=0,name);return html.slice(start,html.indexOf("\nfunction ",start+5))}).join("\n"),context=vm.createContext({sameId:(a,b)=>String(a)===String(b),map:clone(getMap())});vm.runInContext(code,context);context.mindmapSortedLayout(context.map);
 const geometry=map=>[...map.nodes,...map.groups].map(({id,x,y,w,h})=>({id,x,y,w,h}));assert.equal(JSON.stringify(geometry(context.map)),JSON.stringify(geometry(getMap())))
});
assert.deepEqual(runtimeErrors,[]);console.log(`Mobile mindmap UI QA passed (${checks.length} checks).`);window.close();
