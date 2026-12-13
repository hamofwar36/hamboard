(function(root){
  "use strict";

  // Device hand-off coordination shared by the Windows app and the mobile web app.
  //
  // Two kinds of short-lived Drive objects are used. Both are stored as syncType "lease"
  // under sync/leases/ so the existing native list/delete commands accept them.
  //  - commit lease  (sync/leases/lease-*.json): held only while a commit is uploaded.
  //  - presence      (sync/leases/presence-*.json): "this device is editing this document and its
  //    edits arrive shortly". It names one document (project, note or mindmap) in the assetId
  //    field; other devices keep only that document read-only until it disappears or expires.
  //    Presences without a document (written by older app versions) lock nothing.
  const LEASE_PREFIX="sync/leases/";
  const PRESENCE_PREFIX="sync/leases/presence-";
  const PRESENCE_TTL_MS=45000;
  const PRESENCE_RENEW_BEFORE_MS=20000;
  const PRESENCE_IDLE_GRACE_MS=4000;
  const COMMIT_LEASE_TTL_MS=90000;
  const YOUNG_FORK_MS=120000;

  const text=value=>String(value??"");
  const num=value=>{const parsed=Number(value);return Number.isFinite(parsed)?parsed:0};
  const safeId=value=>text(value).replace(/[^A-Za-z0-9_-]/g,"-").slice(0,48)||"device";
  const nonce=()=>{const bytes=new Uint8Array(4);(root.crypto||globalThis.crypto).getRandomValues(bytes);return [...bytes].map(byte=>byte.toString(16).padStart(2,"0")).join("")};
  const shortName=value=>{const trimmed=text(value).replace(/[\u0000-\u001f]/g,"").trim()||"기기";let out="";for(const ch of trimmed){if(new TextEncoder().encode(out+ch).byteLength>60)break;out+=ch}return out};

  function isPresence(object){return text(object?.syncType)==="lease"&&text(object?.objectKey).startsWith(PRESENCE_PREFIX)}
  function isCommitLease(object){return text(object?.syncType)==="lease"&&text(object?.objectKey).startsWith(LEASE_PREFIX)&&!isPresence(object)}

  // Documents that can be locked while another device edits them. The key is the sync entity key
  // ("project:<id>", "note:<id>", "mindmap:<id>"); it travels in the assetId metadata field,
  // which both Drive clients already copy and list (limit 100 bytes on mobile).
  const DOCUMENT_LOCK_TYPES=new Set(["project","note","mindmap"]);
  function lockableDocumentKey(value){
    const key=text(value),split=key.indexOf(":");
    if(split<1||!DOCUMENT_LOCK_TYPES.has(key.slice(0,split))||!key.slice(split+1))return "";
    if(/[\u0000-\u001f]/.test(key)||new TextEncoder().encode(key).byteLength>100)return "";
    return key
  }
  function presenceDocumentKey(object){return lockableDocumentKey(object?.assetId)}

  function presenceObjectKey(deviceId){return `${PRESENCE_PREFIX}${safeId(deviceId)}-${nonce()}.json`}
  function presenceRecord({deviceId,displayName,clientProfile,sessionStartedAtMs,expiresAtMs,baseRevision="",documentKey=""}){
    const key=presenceObjectKey(deviceId),started=Math.max(1,Math.floor(num(sessionStartedAtMs))),expires=Math.max(started+1,Math.floor(num(expiresAtMs))),name=shortName(displayName),doc=lockableDocumentKey(documentKey);
    const content=JSON.stringify({format:"hamboard-sync-presence",formatVersion:1,deviceId:text(deviceId),displayName:name,clientProfile:text(clientProfile),sessionStartedAtMs:started,expiresAtMs:expires,baseRevision:text(baseRevision),documentKey:doc});
    const syncMetadata={syncType:"lease",revision:key.slice(LEASE_PREFIX.length,-5),baseRevision:text(baseRevision),deviceId:text(deviceId),displayName:name,clientProfile:text(clientProfile),createdAtMs:String(started),expiresAtMs:String(expires)};
    if(doc)syncMetadata.assetId=doc;
    return {objectKey:key,content,documentKey:doc,syncMetadata}
  }

  // Latest active presence per device. A presence that claims to last much longer than a presence
  // can (a device whose clock runs ahead) is ignored rather than trusted to lock for minutes.
  function activePresences(objects,now=Date.now()){
    const byDevice=new Map();
    for(const object of objects||[]){
      if(!isPresence(object)||num(object.expiresAtMs)<=now||num(object.expiresAtMs)-now>PRESENCE_TTL_MS*2)continue;
      const deviceId=text(object.deviceId);if(!deviceId)continue;
      const previous=byDevice.get(deviceId);
      if(!previous||num(object.expiresAtMs)>num(previous.expiresAtMs))byDevice.set(deviceId,object)
    }
    return [...byDevice.values()].sort(comparePresence)
  }
  function comparePresence(a,b){return num(a?.createdAtMs)-num(b?.createdAtMs)||text(a?.deviceId).localeCompare(text(b?.deviceId))}

  // Returns the other device's presence that should make this device read-only, or null.
  // A device that started its editing session first keeps editing; later ones wait.
  function blockingPresence(objects,{deviceId,ownSessionStartedAtMs=0,ignore=null,now=Date.now()}={}){
    const self=text(deviceId),own=ownSessionStartedAtMs?{createdAtMs:ownSessionStartedAtMs,deviceId:self}:null;
    for(const other of activePresences(objects,now)){
      if(text(other.deviceId)===self)continue;
      if(ignore&&text(ignore.deviceId)===text(other.deviceId)&&num(ignore.sessionStartedAtMs)===num(other.createdAtMs))continue;
      if(!own||comparePresence(other,own)<0)return other
    }
    return null
  }

  // Other devices' editing locks, one per document (Map documentKey → presence). A device holds one
  // presence at a time, for the document it is editing. When two devices claim the same document,
  // the earlier session keeps it: `own` ({documentKey, sessionStartedAtMs}) is this device's claim.
  function documentLocks(objects,{deviceId,own=null,now=Date.now()}={}){
    const self=text(deviceId),ownKey=lockableDocumentKey(own?.documentKey),ownStart=num(own?.sessionStartedAtMs),mine=ownKey&&ownStart?{createdAtMs:ownStart,deviceId:self}:null,locks=new Map();
    for(const other of activePresences(objects,now)){
      if(text(other.deviceId)===self)continue;
      const key=presenceDocumentKey(other);if(!key||locks.has(key))continue;
      if(mine&&ownKey===key&&comparePresence(mine,other)<0)continue;
      locks.set(key,other)
    }
    return locks
  }

  function activeCommitLeases(objects,now=Date.now()){
    return (objects||[]).filter(object=>isCommitLease(object)&&num(object.expiresAtMs)>now).sort((a,b)=>num(a.createdAtMs)-num(b.createdAtMs)||text(a.deviceId).localeCompare(text(b.deviceId)))
  }
  function expiredLeaseObjects(objects,now=Date.now(),graceMs=60000){
    return (objects||[]).filter(object=>text(object?.syncType)==="lease"&&text(object?.objectKey).startsWith(LEASE_PREFIX)&&num(object.expiresAtMs)>0&&num(object.expiresAtMs)<now-graceMs)
  }

  // Deterministic winner among commits that share one base revision.
  function compareCommits(a,b){return num(a?.createdAtMs)-num(b?.createdAtMs)||text(a?.revision).localeCompare(text(b?.revision))}
  function siblingWinner(commits){return [...(commits||[])].sort(compareCommits)[0]||null}
  // A fork whose heads are all fresh siblings of one parent is expected to heal once the losing
  // device deletes its commit, so callers retry quickly instead of backing off for minutes.
  function isYoungSiblingFork(heads,now=Date.now()){
    const list=heads||[];if(list.length<2)return false;
    const base=text(list[0]?.baseRevision);
    return list.every(item=>text(item?.baseRevision)===base&&now-num(item?.createdAtMs)<YOUNG_FORK_MS)
  }


  // Shared commit/checkpoint topology used by both Windows and Mobile.
  // When multiple heads exist, a single head anchored to a retained checkpoint is canonical;
  // unrelated heads are reported as orphans instead of blocking the healthy chain.
  function commitTopology(objects,baseRevision=""){
    const commits=(objects||[]).filter(item=>item?.syncType==="commit"&&item.revision&&text(item.objectKey).startsWith("sync/commits/"));
    const checkpoints=(objects||[]).filter(item=>item?.syncType==="checkpoint"&&item.revision&&text(item.objectKey).startsWith("sync/checkpoints/"));
    const checkpointRevisions=new Set(checkpoints.map(item=>text(item.revision)).filter(Boolean)),byRevision=new Map();
    for(const item of commits){const revision=text(item.revision);if(byRevision.has(revision))return {error:"duplicate-revision",commits,checkpoints};byRevision.set(revision,item)}
    const parents=new Set(commits.map(item=>text(item.baseRevision)).filter(Boolean)),allHeads=commits.filter(item=>!parents.has(text(item.revision)));
    if(!commits.length)return {commits,checkpoints,heads:[],path:[],head:null,compacted:false,anchorRevision:"",orphanHeads:[],foundBase:!baseRevision,reachedRoot:true,chain:new Set()};
    const reachesCheckpoint=head=>{let cursor=head,seen=new Set();while(cursor){const revision=text(cursor.revision);if(seen.has(revision))return false;seen.add(revision);if(checkpointRevisions.has(revision))return true;const parent=text(cursor.baseRevision);if(!parent)return false;cursor=byRevision.get(parent);if(!cursor)return checkpointRevisions.has(parent)}return false};
    const anchoredHeads=allHeads.filter(reachesCheckpoint),heads=allHeads.length>1&&anchoredHeads.length===1?anchoredHeads:allHeads,orphanHeads=allHeads.filter(item=>!heads.includes(item));
    if(heads.length!==1)return {error:"branched-history",commits,checkpoints,heads:allHeads,orphanHeads,chain:new Set()};
    // `found` is set only when the base revision itself is met on the walk (or is the direct
    // parent of a retained commit). Stopping at a checkpoint never counts as finding the base:
    // commits between the base and that checkpoint are gone, so callers must rebuild from the
    // checkpoint instead of replaying `path` on top of their old base state.
    const head=heads[0],reverse=[],seen=new Set(),chain=new Set(),base=text(baseRevision);let cursor=head,found=!base,compacted=false,anchorRevision="",checkpointHits=0,reachedRoot=false;
    while(cursor){
      const revision=text(cursor.revision);if(seen.has(revision))return {error:"revision-cycle",commits,checkpoints,heads:allHeads,orphanHeads,chain};seen.add(revision);
      if(base&&revision===base){found=true;chain.add(revision);break}
      reverse.push(cursor);chain.add(revision);
      if(checkpointRevisions.has(revision)){checkpointHits++;if(checkpointHits>=2){anchorRevision=revision;compacted=true;break}}
      const parent=text(cursor.baseRevision);if(!parent){reachedRoot=true;break}
      const next=byRevision.get(parent);if(next){cursor=next;continue}
      chain.add(parent);
      // The base commit was garbage-collected but is the direct parent: path is still exactly base→head.
      if(base&&parent===base){found=true;anchorRevision=parent;compacted=true;break}
      if(checkpointRevisions.has(parent)){anchorRevision=parent;compacted=true;break}
      if(checkpointRevisions.has(revision)){anchorRevision=revision;compacted=true;break}
      return {error:"missing-parent",commits,checkpoints,heads:allHeads,head,orphanHeads,chain}
    }
    if(!found&&baseRevision)return {error:"base-revision-missing",commits,checkpoints,heads:allHeads,head,compacted,anchorRevision,orphanHeads,chain,reachedRoot};
    return {commits,checkpoints,heads:allHeads,head,path:reverse.reverse(),compacted,anchorRevision,orphanHeads,foundBase:found,reachedRoot,chain}
  }

  function deviceLabel(entry,ownDisplayName=""){
    const name=text(entry?.displayName)||"다른 기기",id=text(entry?.deviceId);
    return name===text(ownDisplayName)&&id?`${name} ·${id.replace(/[^A-Za-z0-9]/g,"").slice(-4)}`:name
  }

  // One wording for automatic conflict handling on every device. `rows` are {type,title,outcome};
  // outcome: "copy" (the other device's version kept, this device's kept as a copy), "merged",
  // "remote-kept" (the other device's version kept), "local-kept" (another device deleted it, kept here)
  // or "restored" (deleted here, but edited on another device, so it came back).
  const CONFLICT_TYPE_LABELS=Object.freeze({project:"작품",folder:"폴더",mindmap:"마인드맵",note:"노트",character:"캐릭터","character-field-template":"캐릭터 필드",trash:"휴지통 항목","story-template":"스토리 템플릿","calendar-event":"일정","quick-memo":"퀵메모","user-library":"태그·즐겨찾기 설정","work-tracking":"작업 기록"});
  function conflictTypeLabel(type){return CONFLICT_TYPE_LABELS[text(type)]||"항목"}
  function conflictTitle(row){const raw=text(row?.title).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();return raw.length>40?`${raw.slice(0,40)}…`:raw}
  function conflictNotice(rows,{historyNote=false}={}){
    const list=(rows||[]).filter(row=>row&&row.outcome);if(!list.length)return "";
    const named=row=>{const title=conflictTitle(row),label=conflictTypeLabel(row.type);return title?`${label} ‘${title}’`:label};
    if(list.length===1){
      const row=list[0],title=conflictTitle(row),name=named(row);
      if(row.outcome==="copy")return `두 기기에서 다르게 고친 ${name} — 이 기기의 내용은 ‘${title||conflictTypeLabel(row.type)} (충돌 복사본)’으로 따로 저장했어요.`;
      if(row.outcome==="merged")return `두 기기에서 고친 ${name}의 내용을 자동으로 합쳤어요.`;
      if(row.outcome==="local-kept")return `다른 기기에서 삭제한 ${name} — 이 기기에서 고친 내용이 있어 지우지 않고 남겨 두었어요.`;
      if(row.outcome==="restored")return `이 기기에서 삭제한 ${name} — 다른 기기에서 고친 내용이 있어 다시 살렸어요.`;
      return `두 기기에서 같은 부분을 고친 ${name} — 다른 기기의 내용으로 맞췄어요.${historyNote?" 이 기기의 내용은 버전 기록에 보관했어요.":""}`
    }
    const count=outcome=>list.filter(row=>row.outcome===outcome),copies=count("copy"),parts=[];
    if(copies.length){const names=copies.slice(0,2).map(row=>`‘${conflictTitle(row)||conflictTypeLabel(row.type)}’`).join(", ");parts.push(`충돌 복사본으로 보존 ${copies.length}건(${names}${copies.length>2?` 외 ${copies.length-2}건`:""})`)}
    if(count("merged").length)parts.push(`자동 병합 ${count("merged").length}건`);
    if(count("remote-kept").length)parts.push(`다른 기기 내용으로 맞춤 ${count("remote-kept").length}건`);
    if(count("local-kept").length)parts.push(`삭제 대신 보존 ${count("local-kept").length}건`);
    if(count("restored").length)parts.push(`다시 살림 ${count("restored").length}건`);
    return `동기화 충돌 ${list.length}건을 자동으로 처리했어요 · ${parts.join(" · ")}${historyNote&&count("remote-kept").length?" (이 기기의 이전 내용은 버전 기록에 보관)":""}`
  }

  root.HamboardSyncCoordination=Object.freeze({
    conflictTypeLabel,conflictNotice,
    LEASE_PREFIX,PRESENCE_PREFIX,PRESENCE_TTL_MS,PRESENCE_RENEW_BEFORE_MS,PRESENCE_IDLE_GRACE_MS,COMMIT_LEASE_TTL_MS,YOUNG_FORK_MS,
    isPresence,isCommitLease,lockableDocumentKey,presenceDocumentKey,presenceObjectKey,presenceRecord,activePresences,blockingPresence,documentLocks,activeCommitLeases,expiredLeaseObjects,
    compareCommits,siblingWinner,isYoungSiblingFork,commitTopology,deviceLabel
  });
})(typeof globalThis!=="undefined"?globalThis:this);
