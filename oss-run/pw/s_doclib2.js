const {boot,shot,go}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(800); };
(async()=>{
  const {b,p}=await boot();
  await go(p,'doclib',3200);
  await shot(p,'F0-doclib-bank-tab');

  // 1) 点章节节点
  const node=p.locator('.ant-tree-node-content-wrapper').filter({hasText:'序列的索引与切片'}).first();
  if(await node.count()){ await node.click({force:true}); await p.waitForTimeout(2000); await shot(p,'F1-doclib-chapter-filter');
    console.log('after node rows:',(await p.locator('tbody tr').count())); } else console.log('node miss');

  // 2) 勾选两题 -> 组卷篮
  const cb=p.locator('tbody .ant-checkbox-input');
  const n=await cb.count(); console.log('checkbox count',n);
  if(n>=2){ await cb.nth(0).check({force:true}); await cb.nth(1).check({force:true}); await p.waitForTimeout(1500); await shot(p,'F2-doclib-basket'); }

  // 3) 生成试卷
  const mk=p.locator('button').filter({hasText:/生成试卷/}).first();
  if(await mk.count()){ await mk.click({force:true}); await p.waitForTimeout(2000); await shot(p,'F3-doclib-create-paper');
    console.log('modal?',await p.locator('.ant-modal-wrap:visible').count());
    const t=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('MODAL TXT:',t.slice(-700));
    await close(p); }

  // 4) 生成练习
  const ex=p.locator('button').filter({hasText:/生成练习/}).first();
  if(await ex.count()){ await ex.click({force:true}); await p.waitForTimeout(1800); await shot(p,'F4-doclib-create-practice'); await close(p);} 

  // 5) 新增题目
  const add=p.locator('button').filter({hasText:'新增题目'}).first();
  if(await add.count()){ await add.click({force:true}); await p.waitForTimeout(1800); await shot(p,'F5-doclib-add-question');
    console.log('addmodal?',await p.locator('.ant-modal-wrap:visible').count());
    console.log('ADDFORM:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-600));
    await close(p); }

  // 6) 试卷/练习库
  await p.locator('.ant-tabs-tab').filter({hasText:/试卷/}).first().click({force:true});
  await p.waitForTimeout(2200); await shot(p,'F6-doclib-paper-tab');
  await b.close(); console.log('doclib done');
})();
