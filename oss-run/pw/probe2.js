const {boot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'publish',3000);
  const r=await p.evaluate(()=>{
    const out=[];
    document.querySelectorAll('*').forEach(e=>{
      const t=(e.textContent||'').trim();
      if(t.includes('已发布考试管理')&&e.children.length<=2) out.push(e.tagName+' :: '+e.className+' :: '+t.slice(0,30));
    });
    out.push('---tabclass---');
    document.querySelectorAll('[class*=tab]').forEach(e=>{ if(e.children.length<3) out.push(e.tagName+' :: '+e.className+' :: '+(e.innerText||'').replace(/\s+/g,' ').slice(0,30)); });
    return out.slice(0,25);
  });
  console.log(r.join('\n'));
  await b.close();
})();
