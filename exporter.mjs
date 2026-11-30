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
  try { await rl.question(message); } finally { rl.close(); }
};
async function save(file, content) {
  await writeFile(file + '.tmp',content,{mode:0o600});
  await rename(file+'.tmp',file);
}
if (!['login','export'].includes(mode)) throw Error('Use login or export');
if (mode === 'export' && (!project || new URL(project).origin !== root || !/^\/g\/[^/]+\/project\/?$/.test(new URL(project).pathname))) throw Error('Supply the exact ChatGPT project URL');
const context = await chromium.launchPersistentContext('.browser-profile',{headless:false});
try {
  const page = context.pages()[0] || await context.newPage();
  if(mode==='login'){
    await page.goto(root);
    await pause('Sign in manually, then press Enter here. ');
  } else {
    await mkdir(out,{recursive:true,mode:0o700});
    await page.goto(project,{waitUntil:'domcontentloaded'});
    await pause('Confirm the project is visible in VNC and its sidebar is expanded, then press Enter. ');
    if (/just a moment/i.test(await page.title())) throw Error('Verification page; export stopped.');
    const projectId = new URL(project).pathname.split('/')[2];
    const container = page.locator('div[data-sidebar-project-kind][data-sidebar-project-container-id="project:' + projectId + '"]');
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
    const rows=[...found.values()];
    const urls=rows.map(r=>r.url);
    console.log('Candidate chats:',urls.length);
    if(!urls.length) throw Error('No project chat links found.');
    await save(path.join(out,projectId+'-index.json'),JSON.stringify(rows,null,2)+'\n');
    rows.forEach((r,i)=>console.log(i+1,r.title));
    const rl=createInterface({input:process.stdin,output:process.stdout});
    let selected;
    try { selected=await rl.question('Select chat numbers, all, or index (save list only): '); } finally {rl.close();}
    if(selected.trim()==='index'){console.log('Index saved.');}
    const indexes=selected.trim()==='index'?[]:selected.trim()==='all'?rows.map((_,i)=>i):[...new Set(selected.split(',').map(s=>Number(s.trim())-1))];
    if(indexes.some(i=>!Number.isInteger(i)||i<0||i>=urls.length)) throw Error('Invalid selection');
    let failures=0;
    for(const i of indexes){
      const url=urls[i];
      try{
        await page.goto(url,{waitUntil:'domcontentloaded'});
        if (/just a moment/i.test(await page.title())) throw Error('Verification page; stop and check manually.');
        const turns=page.locator('main [data-message-author-role]');
        await turns.first().waitFor({timeout:20000});
        await pause('Verify the chat and scroll/load all messages if needed; Enter to capture. ');
        const messages=await turns.evaluateAll(nodes=>nodes.map(n=>({role:n.getAttribute('data-message-author-role'),id:n.getAttribute('data-message-id'),text:n.innerText})).filter(m=>m.text.trim()));
        if(!messages.length) throw Error('No rendered messages');
        const id=new URL(url).pathname.split('/').filter(Boolean).at(-1);
        const title=rows[i].title || await page.title();
        const payload={schemaVersion:1,id,url,title,messages};
        const digest=hash(JSON.stringify(payload));
        const file=path.join(out,id+'.json');
        let old;
        try {old=JSON.parse(await readFile(file,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
        if(old?.digest===digest){console.log('Unchanged',id);continue;}
        await save(file,JSON.stringify({...payload,digest,capturedAt:new Date().toISOString(),completeness:'visible DOM only; not independently verified'},null,2)+'\n');
        await save(path.join(out,id+'.md'), '# '+title+'\n\nSource: '+url+'\n\n'+messages.map(m=>'## '+m.role+'\n\n'+m.text).join('\n\n'));
        console.log('Saved',id,'messages:',messages.length);
      }catch(e){failures++;console.error('Failed',url,e.message);}
    }
    if(failures)process.exitCode=1;
  }
} finally {await context.close();}
