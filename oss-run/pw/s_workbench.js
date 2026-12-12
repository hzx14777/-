const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'workbench',3200);
  await shot(p,'N0-workbench-step1');
  console.log('STEP1:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(320,900));
  // 选课程卡片
  const card=p.locator('.yj-course-card, [class*=course-card]').first();
  console.log('course cards:',await p.locator('.yj-course-card, [class*=course-card]').count());
  if(await card.count()){ await card.click({force:true}); await p.waitForTimeout(2200); await shot(p,'N1-workbench-course-selected');
    console.log('AFTER COURSE:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(320,800)); }
  // 选章节
  const ch=p.locator('.yj-chapter-item, [class*=chapter-item]').first();
  console.log('chapter items:',await p.locator('.yj-chapter-item, [class*=chapter-item]').count());
  if(await ch.count()){ await ch.click({force:true}); await p.waitForTimeout(1800); await shot(p,'N2-workbench-chapter-selected'); }
  // 下一步
  const nx=p.locator('button').filter({hasText:/下一步/}).first();
  if(await nx.count()){ await nx.click({force:true}); await p.waitForTimeout(2200); await shot(p,'N3-workbench-step2-params');
    console.log('STEP2:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(320,1000)); }
  await b.close(); console.log('wb done');
})();
