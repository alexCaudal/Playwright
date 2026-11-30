import { chromium } from 'playwright';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
if (!process.stdin.isTTY) throw Error('Run interactively from a terminal, not a pipe or heredoc');
process.umask(0o077);
const mode = process.argv[2];
const project = process.argv[3];
const root = 'https://chatgpt.com';
const out = path.resolve('exports');
function projectRoute(url, projectId, chatId=null){
  try{
    const u=new URL(url);
    const p=u.pathname.split('/').filter(Boolean);
    if(u.origin!==root || p[0]!=='g')return false;
    if(p[1]!==projectId && !(p[1]?.startsWith(projectId+'-') && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(p[1].slice(projectId.length+1))))return false;
    return chatId===null ? p.length===3 && p[2]==='project' :
      (p.length===4 && p[2]==='c' && p[3]===chatId) ||
      (p.length===5 && p[2]==='shared' && p[3]==='c' && p[4]===chatId);
  }catch{return false;}
}

const hash = s => createHash('sha256').update(s).digest('hex');
const pause = async message => {
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try { return await rl.question(message); } finally { rl.close(); }
};
async function save(file, content) {
  await writeFile(file + '.tmp',content,{mode:0o600});
  await rename(file+'.tmp',file);
}
if (!['login','export'].includes(mode)) throw Error('Use login or export');
if (mode === 'export' && (!project || new URL(project).origin !== root || !/^\/g\/[^/]+\/project\/?$/.test(new URL(project).pathname))) throw Error('Supply the exact ChatGPT project URL');
const context = await chromium.launchPersistentContext('.browser-profile',{headless:false});
try {
  let page = context.pages()[0] || await context.newPage();
  const observed = new WeakSet();
  function observe(p) {
    if(observed.has(p)) return;
    observed.add(p);
    console.log('[browser] tab opened');
    p.on('close',()=>console.log('[browser] tab closed'));
    p.on('crash',()=>console.log('[browser] tab crashed'));
  }
  context.pages().forEach(observe);
  context.on('page',observe);
  context.on('close',()=>console.log('[browser] context closed'));
  async function selectTab(expected, selector) {
    const target = new URL(expected);
    const candidates = context.pages().filter(p=>{
      if(p.isClosed()) return false;
      try { const u=new URL(p.url()); return projectRoute(u.href,target.pathname.split('/')[2]); } catch {return false;}
    });
    for(const p of candidates){
      try { if(await p.locator(selector).first().isVisible()) return p; } catch {}
    }
    throw Error('No controlled tab with the expected page and visible content. Open the project in the Chromium window launched by this script; if Google opened a different browser profile, it may not belong to this context. Controlled tabs: '+context.pages().filter(p=>!p.isClosed()).length);
  }
  if(mode==='login'){
    await page.goto(root);
    await pause('Sign in manually, then press Enter here. ');
  } else {
    await mkdir(out,{recursive:true,mode:0o700});
    await page.goto(root,{waitUntil:'domcontentloaded',timeout:45000}).catch(e=>console.log('[browser] Initial navigation incomplete; inspect VNC manually.'));
    const projectId = new URL(project).pathname.split('/')[2];
    const projectSelector = 'div[data-sidebar-project-kind][data-sidebar-project-container-id="project:' + projectId + '"]';
    async function waitForProject(){
      for(;;){
        const action=await pause('In VNC, complete any verification/sign-in manually, select the intended workspace and open the project. Expand sidebar. Enter to check, q to quit: ');
        if(action.trim().toLowerCase()==='q') return null;
        try{return await selectTab(project,projectSelector+' [role="list"][aria-label]');}
        catch(e){console.log('[AUTH_REQUIRED_OR_PROJECT_NOT_READY]',e.message);}
      }
    }
    let active=await waitForProject();
    while(active){
    page=active;
    console.log('[browser] project tab selected');
    const container = page.locator(projectSelector);
    const list = container.locator('[role="list"][aria-label]');
    await list.waitFor({state:'visible',timeout:15000});
    const found = new Map();
    async function collect(){
      const rows=await list.locator('[data-sidebar-archive-chatgpt-id]').evaluateAll(nodes=>nodes.map(n=>({
        id:n.getAttribute('data-sidebar-archive-chatgpt-id'),
        title:n.querySelector('[data-thread-title]')?.textContent?.trim(),
        url:n.querySelector('a[data-interactive-row-link]')?.href
      })));
      for(const row of rows){
        if(!row.url || !/^[a-zA-Z0-9-]+$/.test(row.id)) continue;
        const u=new URL(row.url);
        if(projectRoute(u.href,projectId,row.id)) found.set(row.id,row);
      }
    }
    await collect();
    for(let round=0;round<200;round++){
      const more=list.getByRole('button',{name:'Show more',exact:true});
      if(!await more.isVisible()) break;
      const before=await list.locator('[data-sidebar-archive-chatgpt-id]').count();
      await more.click();
      await page.waitForFunction(({id,before})=>{
        const box=document.querySelector('div[data-sidebar-project-kind][data-sidebar-project-container-id="project:'+id+'"]');
        return box && box.querySelectorAll('[data-sidebar-archive-chatgpt-id]').length>before;
      },{id:projectId,before},{timeout:15000});
      await collect();
      console.log('Discovered:',found.size);
    }
    if(await list.getByRole('button',{name:'Show more',exact:true}).isVisible()) throw Error('Pagination incomplete; export stopped.');
    // Prefer original links from the central project list, including shared routes.
    const central=await page.locator('main a[href]').evaluateAll(nodes=>nodes.map(a=>({url:a.href,title:a.querySelector('[data-thread-title]')?.textContent?.trim() || a.innerText.split('\n').map(x=>x.trim()).filter(Boolean).find(x=>! /^[A-Z]{2}$/.test(x)) || '(untitled)'})));
    for(const row of central){
      const u=new URL(row.url);
      const parts=u.pathname.split('/').filter(Boolean);
      const id=parts.at(-1);
      if(!/^[a-zA-Z0-9-]+$/.test(id) || !projectRoute(u.href,projectId,id)) continue;
      const old=found.get(id);
      if(!old || u.pathname.includes('/shared/c/')) found.set(id,{id,title:old?.title || row.title,url:row.url});
    }
    const rows=[...found.values()];
    const urls=rows.map(r=>r.url);
    console.log('Candidate chats:',urls.length);
    if(!urls.length) throw Error('No project chat links found.');
    await save(path.join(out,projectId+'-index.json'),JSON.stringify(rows,null,2)+'\n');
    rows.forEach((r,i)=>console.log(i+1,r.title));
    const rl=createInterface({input:process.stdin,output:process.stdout});
    let selected;
    try { selected=await rl.question('Select chat numbers, all, resume (missing snapshots), or index: '); } finally {rl.close();}
    if(selected.trim()==='index'){console.log('Index saved.');}
    const choice=selected.trim().toLowerCase();
    let indexes=choice==='index'?[]:choice==='all'||choice==='resume'?rows.map((_,i)=>i):[...new Set(selected.split(',').map(s=>Number(s.trim())-1))];
    if(choice==='resume'){
      const pending=[];
      for(const i of indexes){
        try{
          const saved=JSON.parse(await readFile(path.join(out,rows[i].id+'.json'),'utf8'));
          const md=await readFile(path.join(out,rows[i].id+'.md'),'utf8');
          if(saved.schemaVersion!==3 || saved.projectId!==projectId || saved.id!==rows[i].id || !saved.messages?.length || !md.trim() || saved.scanReport?.startReached!==true || saved.scanReport?.endReached!==true || !Array.isArray(saved.scanReport?.warnings) || saved.scanReport.warnings.length!==0)pending.push(i);
        }catch{pending.push(i);}
      }
      indexes=pending;
      console.log('Pending snapshots:',indexes.length);
    }
    if(indexes.some(i=>!Number.isInteger(i)||i<0||i>=urls.length)) throw Error('Invalid selection');
    let failures=0;
    let savedCount=0, skipped=0, drafts=0;
    batch: for(const i of indexes){
      const url=urls[i];
      for(;;){
      try{
        // Open via the visible UI manually; never retry a security challenge automatically.
        const selector='[data-user-message-bubble="true"], [data-markdown-text-style="assistant-message"], [data-message-author-role]';
        console.log('Open this chat in VNC via the project list:',rows[i].title);
        const action=await pause('After the conversation is visible, press Enter to scan its rendered history. Type s to skip or q to stop this batch: ');
        if(action.trim().toLowerCase()==='q')break batch;
        if(action.trim().toLowerCase()==='s'){skipped++;continue batch;}
        const idExpected=rows[i].id;
        const candidates=context.pages().filter(p=>{
          if(p.isClosed())return false;
          try{
            const u=new URL(p.url());
            return projectRoute(u.href,projectId,idExpected);
          }catch{return false;}
        });
        page=undefined;
        for(const p of context.pages().filter(p=>!p.isClosed())){
          console.log('[tab]',new URL(p.url()).pathname, 'expected:',idExpected,'messages:',await p.locator(selector).count());
        }
        for(const p of candidates){
          if(/just a moment|verify you are human/i.test(await p.title()))continue;
          const visible=await p.locator(selector).evaluateAll(ns=>ns.some(n=>n.getBoundingClientRect().height>0 && getComputedStyle(n).visibility==='visible'));
          if(visible){page=p;break;}
        }
        if(!page)throw Error('Expected conversation is not visibly loaded; stop export and restore access manually.');
        const expectedPath=new URL(page.url()).pathname;
        const sc=page.locator('[class*="scrollContainer-"]').filter({has:page.locator(selector)});
        if(await sc.count()!==1)throw Error('Cannot identify unique conversation scroll container.');
        const blocks=new Map(), edges=new Map(), warnings=new Set();
        let scans=0, endReached=false, previous=[];
        async function snapshot(){
          if(new URL(page.url()).pathname!==expectedPath)throw Error('Conversation changed during scan.');
          const result=await sc.evaluate((root,selector)=>{
            const bounds=root.getBoundingClientRect();
            const turns=[...root.querySelectorAll('[data-turn-key]')].filter(n=>n.getClientRects().length);
            return {top:root.scrollTop,max:Math.max(0,root.scrollHeight-root.clientHeight),height:root.clientHeight,turns:turns.map(t=>{
              const nodes=[...t.querySelectorAll(selector)];
              const set=new Set(nodes);
              return {key:t.getAttribute('data-turn-key'),position:t.getBoundingClientRect().top-bounds.top+root.scrollTop,messages:nodes.filter(n=>{
                for(let p=n.parentElement;p&&p!==t;p=p.parentElement)if(set.has(p))return false;
                return n.getClientRects().length>0 && getComputedStyle(n).visibility==='visible';
              }).map(n=>({
                role:n.getAttribute('data-message-author-role') || (n.matches('[data-user-message-bubble]')?'user':'assistant'),
                id:n.getAttribute('data-message-id') || n.querySelector('[data-dil-source-message-id]')?.getAttribute('data-dil-source-message-id') || null,
                text:n.innerText.trim()
              })).filter(m=>m.text)};
            })};
          },selector);
          if(!result.turns.length)throw Error('No rendered turn keys; scan stopped, inspect browser manually.');
          return result;
        }
        const signature=x=>JSON.stringify(x.turns.map(t=>[t.key,t.messages]));
        async function stabilizeBoundary(atEnd){
          let last=null;
          for(let attempt=1;attempt<=5;attempt++){
            await sc.evaluate((n,end)=>{n.scrollTop=end?n.scrollHeight:0;},atEnd);
            await page.waitForTimeout(500);
            const a=await snapshot();
            await page.waitForTimeout(350);
            const b=await snapshot();
            last=b;
            const near=x=>atEnd?x.max-x.top<=3:x.top<3;
            if(near(a)&&near(b)&&Math.abs(a.top-b.top)<2&&Math.abs(a.max-b.max)<3&&signature(a)===signature(b)){
              console.log('[boundary]',atEnd?'end':'start','confirmed',attempt,Math.round(b.top),'/',Math.round(b.max));
              return {ok:true,snap:b};
            }
            console.log('[boundary]',atEnd?'end':'start','retry',attempt,Math.round(b.top),'/',Math.round(b.max));
          }
          return {ok:false,snap:last};
        }
        const start=await stabilizeBoundary(false);
        let startReached=start.ok;
        if(!startReached){
          warnings.add('Start boundary did not stabilize');
          console.log('[scan] Start boundary unconfirmed; will save diagnostic draft only');
        }
        for(let step=0;step<2000;step++){
          let snap=step===0?start.snap:await snapshot();
          // Allow virtualized content to settle before accumulating.
          for(let attempt=0;attempt<5;attempt++){
            await page.waitForTimeout(250);
            const next=await snapshot();
            const signature=x=>JSON.stringify(x.turns.map(t=>[t.key,t.messages]));
            const stable=signature(next)===signature(snap) && Math.abs(next.top-snap.top)<2;
            snap=next;
            if(stable)break;
            if(attempt===4)warnings.add('Some snapshots did not settle');
          }
          if(step===0 && snap.top>=3){startReached=false;warnings.add('Start position changed before capture');}
          scans++;
          const keys=snap.turns.map(t=>t.key);
          if(previous.length&&!keys.some(k=>previous.includes(k)))warnings.add('Adjacent snapshots had no shared turn key');
          previous=keys;
          for(let j=0;j<snap.turns.length;j++){
            const t=snap.turns[j];
            if(!t.key){warnings.add('Missing turn key');continue;}
            const old=blocks.get(t.key);
            if(old && JSON.stringify(old.messages)!==JSON.stringify(t.messages)){
              warnings.add('Turn content changed during scan');
              if(JSON.stringify(t.messages).length>=JSON.stringify(old.messages).length)blocks.set(t.key,t);
            }else if(!old)blocks.set(t.key,t);
            if(j>0&&keys[j-1]!==t.key){
              if(!edges.has(keys[j-1]))edges.set(keys[j-1],new Set());
              edges.get(keys[j-1]).add(t.key);
            }
          }
          if(step%10===0)console.log('[scan]',Math.round(snap.top),'/',Math.round(snap.max),'turns:',blocks.size);
          if(snap.top>=snap.max-3){
            const end=await stabilizeBoundary(true);
            // Capture the confirmed endpoint in the next iteration if it contains new content.
            if(end.ok && signature(end.snap)===signature(snap) && Math.abs(end.snap.max-snap.max)<3){endReached=true;break;}
            if(end.ok){continue;}
            warnings.add('End boundary did not stabilize');
            break;
          }
          const target=Math.min(snap.max,snap.top+Math.max(50,snap.height*0.45));
          await sc.evaluate((n,y)=>{n.scrollTop=y;},target);
          await page.waitForTimeout(250);
        }
        const ordered=[...blocks.values()];
        // First encounter during forward traversal preserves order; validate observed edges.
        const ranks=new Map(ordered.map((t,i)=>[t.key,i]));
        for(const [from,tos] of edges)for(const to of tos)if(ranks.get(from)>=ranks.get(to))warnings.add('Observed turn ordering conflict');
        if(!startReached||!endReached)warnings.add('Scroll boundaries not both reached');
        if(ordered.some(t=>!t.messages.length))warnings.add('One or more turns had no recognized text');
        const scanReport={scans,turns:ordered.length,startReached,endReached,warnings:[...warnings]};
        console.log('[scan report]',JSON.stringify(scanReport));
        const messages=ordered.flatMap(t=>t.messages.map((m,i)=>({...m,turnKey:t.key,positionInTurn:i})));
        messages.forEach((m,i)=>{m.index=i+1;m.textHash=hash(m.text);});
        console.log('Parsed roles:',JSON.stringify(messages.reduce((a,m)=>(a[m.role]=(a[m.role]||0)+1,a),{})));
        if(!messages.length)warnings.add('No rendered messages');
        const id=new URL(url).pathname.split('/').filter(Boolean).at(-1);
        const title=await page.title() || rows[i].title;
        const payload={schemaVersion:3,id,projectId,url:page.url(),title,messages};
        scanReport.warnings=[...warnings];
        const digest=hash(JSON.stringify(payload));
        if(!startReached || !endReached || warnings.size || !messages.length){
          const dir=path.join(out,'diagnostics');
          await mkdir(dir,{recursive:true,mode:0o700});
          const draft=path.join(dir,id+'-'+Date.now()+'.partial.json');
          await save(draft,JSON.stringify({...payload,digest,capturedAt:new Date().toISOString(),scanReport,completeness:'partial diagnostic only; not for ingestion'},null,2)+'\n');
          drafts++;
          console.log('[draft]',draft,'messages:',messages.length);
          throw Error('Scan validation failed; final snapshot left unchanged');
        }
        const file=path.join(out,id+'.json');
        let old;
        try {old=JSON.parse(await readFile(file,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
        if(old?.digest===digest){console.log('Unchanged',id);}
        await save(file,JSON.stringify({...payload,digest,capturedAt:new Date().toISOString(),scanReport,completeness:'rendered scroll traversal; not independently verified'},null,2)+'\n');
        await save(path.join(out,id+'.md'), '# '+title+'\n\nSource: '+url+'\n\n'+messages.map(m=>'## '+m.role+'\n\n'+m.text).join('\n\n'));
        console.log('Saved',id,'messages:',messages.length);
        savedCount++;
        continue batch;
      }catch(e){
        failures++;console.error('Failed',rows[i].title,e.message);
        const next=await pause('Inspect VNC manually. Type r to retry this chat after restoring access, s to skip, or q to stop: ');
        if(next.trim().toLowerCase()==='r')continue;
        if(next.trim().toLowerCase()==='s'){skipped++;continue batch;}
        break batch;
      }
      }
    }
    console.log('[batch report]',JSON.stringify({saved:savedCount,skipped,drafts,failedAttempts:failures,selected:indexes.length,unfinished:indexes.length-savedCount-skipped}));
    if(failures)process.exitCode=1;
    const next=await pause('Batch finished. Enter to start another batch in the same browser, q to exit: ');
    if(next.trim().toLowerCase()==='q')break;
    active=await waitForProject();
    if(!active)break;
    page=active;
    }
  }
} finally {await context.close().catch(()=>{});}
