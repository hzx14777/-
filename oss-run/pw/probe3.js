const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'manage',3200);
  const info=await p.evaluate(()=>{
    const tr=document.querySelector('tbody tr');
    if(!tr) return {err:'no row'};
    return {html:tr.innerHTML.slice(0,900), text:tr.innerText.replace(/\s+/g,' ').slice(0,300),
      btns:[...tr.querySelectorAll('button')].map(b=>b.innerText), links:[...tr.querySelectorAll('a')].map(a=>a.innerText)};
  });
  console.log(JSON.stringify(info,null,1).slice(0,1600));
  await shot(p,'J0-manage-paper-tab');
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2400);
  const info2=await p.evaluate(()=>{
    const tr=document.querySelector('tbody tr');
    if(!tr) return {err:'no row'};
    return {text:tr.innerText.replace(/\s+/g,' ').slice(0,300),btns:[...tr.querySelectorAll('button')].map(b=>b.innerText),links:[...tr.querySelectorAll('a')].map(a=>a.innerText)};
  });
  console.log('EXAM TAB:',JSON.stringify(info2,null,1).slice(0,900));
  await shot(p,'J1-manage-exam-tab');
  await b.close();
})();
