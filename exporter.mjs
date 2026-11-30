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
      try { const u=new URL(p.url()); return u.origin===target.origin && u.pathname.replace(/\/$/,'')===target.pathname.replace(/\/$/,''); } catch {return false;}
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
    if(!active)return;
    page=active;
    for(;;){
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
        if(u.origin===root && u.pathname==='/g/'+projectId+'/c/'+row.id) found.set(row.id,row);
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
    const central=await page.locator('main a[href]').evaluateAll(nodes=>nodes.map(a=>({url:a.href,title:a.innerText.split('\n')[0].trim()})));
    for(const row of central){
      const u=new URL(row.url);
      const parts=u.pathname.split('/').filter(Boolean);
      const id=parts.at(-1);
      if(u.origin!==root || !/^[a-zA-Z0-9-]+$/.test(id) || !['/g/'+projectId+'/c/'+id,'/g/'+projectId+'/shared/c/'+id].includes(u.pathname)) continue;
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
          if(saved.projectId!==projectId || saved.id!==rows[i].id || !saved.messages?.length || !md.trim())pending.push(i);
        }catch{pending.push(i);}
      }
      indexes=pending;
      console.log('Pending snapshots:',indexes.length);
    }
    if(indexes.some(i=>!Number.isInteger(i)||i<0||i>=urls.length)) throw Error('Invalid selection');
    let failures=0;
    for(const i of indexes){
      const url=urls[i];
      try{
        // Open via the visible UI manually; never retry a security challenge automatically.
        const selector='[data-user-message-bubble="true"], [data-markdown-text-style="assistant-message"], [data-message-author-role]';
        console.log('Open this chat in VNC via the project list:',rows[i].title);
        const action=await pause('After the conversation is visible, scroll/load its history and press Enter. Type q to stop this batch: ');
        if(action.trim().toLowerCase()==='q')break;
        const idExpected=rows[i].id;
        const candidates=context.pages().filter(p=>{
          if(p.isClosed())return false;
          try{
            const u=new URL(p.url());
            return u.origin===root && ['/g/'+projectId+'/c/'+idExpected,'/g/'+projectId+'/shared/c/'+idExpected].includes(u.pathname);
          }catch{return false;}
        });
        page=undefined;
        for(const p of candidates){
          if(/just a moment/i.test(await p.title()))continue;
          if(await p.locator(selector).first().isVisible()){page=p;break;}
        }
        if(!page)throw Error('Expected conversation is not visibly loaded; stop export and restore access manually.');
        const messages=await page.locator(selector).evaluateAll(nodes=>{
          const set=new Set(nodes);
          return nodes.filter(n=>{
            for(let p=n.parentElement;p;p=p.parentElement)if(set.has(p))return false;
            return n.getClientRects().length>0;
          }).map(n=>{
            const role=n.getAttribute('data-message-author-role') || (n.matches('[data-user-message-bubble]')?'user':'assistant');
            const id=n.getAttribute('data-message-id') || n.querySelector('[data-dil-source-message-id]')?.getAttribute('data-dil-source-message-id') || null;
            return {role,id,text:n.innerText.trim()};
          }).filter(m=>m.text);
        });
        messages.forEach((m,i)=>{m.index=i+1;m.textHash=hash(m.text);});
        console.log('Parsed roles:',JSON.stringify(messages.reduce((a,m)=>(a[m.role]=(a[m.role]||0)+1,a),{})));
        if(!messages.length) throw Error('No rendered messages');
        const id=new URL(url).pathname.split('/').filter(Boolean).at(-1);
        const title=rows[i].title || await page.title();
        const payload={schemaVersion:2,id,projectId,url:page.url(),title,messages};
        const digest=hash(JSON.stringify(payload));
        const file=path.join(out,id+'.json');
        let old;
        try {old=JSON.parse(await readFile(file,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
        if(old?.digest===digest){console.log('Unchanged',id);continue;}
        await save(file,JSON.stringify({...payload,digest,capturedAt:new Date().toISOString(),completeness:'visible DOM only; not independently verified'},null,2)+'\n');
        await save(path.join(out,id+'.md'), '# '+title+'\n\nSource: '+url+'\n\n'+messages.map(m=>'## '+m.role+'\n\n'+m.text).join('\n\n'));
        console.log('Saved',id,'messages:',messages.length);
      }catch(e){failures++;console.error('Failed',rows[i].title,e.message);break;}
    }
    if(failures)process.exitCode=1;
    const next=await pause('Batch finished. Enter to start another batch in the same browser, q to exit: ');
    if(next.trim().toLowerCase()==='q')break;
    active=await waitForProject();
    if(!active)break;
    page=active;
    }
  }
} finally {await context.close().catch(()=>{});}
