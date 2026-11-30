import { chromium } from 'playwright';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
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
    await pause('Open the intended project, expand its chat list and load all desired chats. Press Enter here. ');
    const urls = await page.locator('a[href]').evaluateAll(anchors=>[...new Set(anchors.map(a=>a.href).filter(h=>new URL(h).origin===location.origin && /\/c\/[a-zA-Z0-9-]+\/?$/.test(new URL(h).pathname)))]);
    console.log('Candidate chats:',urls.length);
    if(!urls.length) throw Error('No chat links found; check project view.');
    urls.forEach((u,i)=>console.log(i+1,u));
    const rl=createInterface({input:process.stdin,output:process.stdout});
    let selected;
    try { selected=await rl.question('Enter comma-separated numbers of chats confirmed to belong to the project: '); } finally {rl.close();}
    const indexes=[...new Set(selected.split(',').map(s=>Number(s.trim())-1))];
    if(!indexes.length || indexes.some(i=>!Number.isInteger(i)||i<0||i>=urls.length)) throw Error('Invalid selection');
    let failures=0;
    for(const i of indexes){
      const url=urls[i];
      try{
        await page.goto(url,{waitUntil:'domcontentloaded'});
        const turns=page.locator('main [data-message-author-role]');
        await turns.first().waitFor({timeout:20000});
        await pause('Verify the chat and scroll/load all messages if needed; Enter to capture. ');
        const messages=await turns.evaluateAll(nodes=>nodes.map(n=>({role:n.getAttribute('data-message-author-role'),id:n.getAttribute('data-message-id'),text:n.innerText})).filter(m=>m.text.trim()));
        if(!messages.length) throw Error('No rendered messages');
        const id=new URL(url).pathname.split('/').filter(Boolean).at(-1);
        const title=await page.title();
        const payload={schemaVersion:1,id,url,title,messages};
        const digest=hash(JSON.stringify(payload));
        const file=path.join(out,id+'.json');
        let old;
        try {old=JSON.parse(await readFile(file,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
        if(old?.digest===digest){console.log('Unchanged',id);continue;}
        await save(file,JSON.stringify({...payload,digest,capturedAt:new Date().toISOString(),completeness:'visible DOM only; not independently verified'},null,2)+'\n');
        await save(path.join(out,id+'.md'), '# '+title+'\n\nSource: '+url+'\n\n'+messages.map(m=>'## '+m.role+'\n\n'+m.text).join('\n\n'));
        console.log('Saved',id);
      }catch(e){failures++;console.error('Failed',url,e.message);}
    }
    if(failures)process.exitCode=1;
  }
} finally {await context.close();}
