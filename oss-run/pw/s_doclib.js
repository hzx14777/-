const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'doclib',3500);
  await shot(p,'F0-doclib-bank-tab');
  const tree=await p.evaluate(()=>{
    const items=[...document.querySelectorAll('*')].filter(e=>/yj-tree|tree-node|course/i.test(e.className+''));
    return items.slice(0,8).map(e=>e.className+'').join('\n');
  });
  console.log('TREE CLASSES:/n'+tree);
  const body=(await p.locator('body').innerText()).replace(/\s+/g,' ');
  console.log('BODY:',body.slice(300,900));
  await b.close();
})();
