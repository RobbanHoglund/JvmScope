import {fileURLToPath} from 'node:url';
import {test,expect} from './fixtures.js';
test('TDA reports observed counts and missing synchronizer coverage for a real owner',async({page,appUrl})=>{
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    const files=['coverage-default.txt','coverage-with-locks.txt','coverage.json'];
    await page.locator('#fileInput').setInputFiles(files.map(name=>fileURLToPath(new URL(`../../tda/fixtures/ga-regressions/${name}`,import.meta.url))));
    await expect(page.locator('#dumpSelect option')).toHaveCount(3);
    const locksHeader=page.getByRole('columnheader',{name:'Locks observed',exact:true});
    expect(await locksHeader.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);
    for(const [index,count,coverage] of [[0,0,'Ownable synchronizers not reported'],[1,1,'Ownable synchronizers reported'],[2,0,'Ownable synchronizers not reported']]){
        await page.locator('#dumpSelect').selectOption(String(index));
        await page.locator('#threadTableBody tr').filter({hasText:'audit-ownable-owner'}).getByRole('button',{name:'Details',exact:true}).click();
        await expect(page.locator('#threadModalSummary')).toContainText(`Locks observed ${count}`);
        await page.getByRole('tab',{name:'Locks',exact:true}).click();
        await expect(page.locator('#threadModal .thread-details-sidebar')).toContainText(coverage);
        await expect(page.locator('#threadModal .thread-details-sidebar')).toContainText('not total ownership');
        await page.locator('#threadModalClose2').click();
    }
});
test('TDA shows a BLOCKED thread whose monitor the dump does not name as unknown',async({page,appUrl})=>{
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#fileInput').setInputFiles(fileURLToPath(new URL('../../tda/fixtures/notified-waiters/file-jdk27.txt',import.meta.url)));
    const row=page.locator('#threadTableBody tr').filter({hasText:'reenter-nested'});
    await expect(row).toContainText('Blocked, monitor not named');
    await expect(row).toContainText('monitor not named · 0 held');
    await expect(page.locator('#threadTableBody tr').filter({hasText:'reenter-single'})).toContainText('1 waits · 0 held');
    // Contention with a known owner comes first. The unnamed monitor is one step below it.
    const unnamed=page.getByRole('heading',{name:'Blocked on a monitor that is not named'});
    await expect(page.getByRole('heading',{name:'Observed lock contention'}).first()).toBeVisible();
    await expect(unnamed).toBeHidden();
    await page.getByText('All findings (3)').click();
    await expect(unnamed).toBeVisible();
    await row.getByRole('button',{name:'Details',exact:true}).click();
    await page.getByRole('tab',{name:'Locks',exact:true}).click();
    const locks=page.locator('#threadModal .thread-details-sidebar');
    await expect(locks).toContainText('Monitor not named in the dump');
    await expect(locks).toContainText('Monitor details incomplete');
    await expect(locks).not.toContainText('No lock evidence was parsed');
});
