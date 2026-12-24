'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEphemeralDb } = require('../db/test-helper');
const { runMigrations } = require('../../server/db/migrate');
const { seedDatabase } = require('../../server/seed/seed');
const { hashPassword } = require('../../server/lib/crypto');
const { launchChromium, startTestServer, signInViaUi, signOutViaUi } = require('./helpers');

test('Structure requires staff status even after the editor module has loaded', async () => {
  const db = await createEphemeralDb('lex_structure');
  const password = 'LocalFixturePass123!';
  const bootstrapEmail = 'admin@town.test';
  const bootstrapHash = await hashPassword(password);
  const email = 'clerk@town.test';
  let srv, browser;
  try {
    await runMigrations({ pool: db.pool });
    await seedDatabase({ pool:db.pool, config:{bootstrapEmail, bootstrapHash} });
    await db.pool.query(
      "INSERT INTO users (email,display_name,password_hash,status) VALUES ($1,'Town Clerk',$2,'active')",
      [email,bootstrapHash]
    );
    srv = await startTestServer({pool:db.pool,databaseUrl:db.dbUrl});
    browser = await launchChromium();
    const admin = await browser.newPage();
    const clerk = await browser.newPage();
    const tab = clerk.locator('nav a[href="#structure"]');
    const editor = srv.baseUrl + '/#structure/g/4-2-1';
    await signInViaUi(admin,srv.baseUrl,{email:bootstrapEmail,password});
    await signInViaUi(clerk,srv.baseUrl,{email,password});
    assert.equal(await tab.isVisible(),false);
    await clerk.goto(editor);
    await clerk.waitForSelector('#structure-access');
    assert.equal(await clerk.locator('.editwrap').count(),0);
    await admin.getByRole('button',{name:'Grant Structure access'}).click();
    await admin.waitForSelector('.adm-structure[data-grant="false"]');
    await clerk.reload();
    await clerk.waitForSelector('#all');
    assert.equal(await tab.isVisible(),true);
    await clerk.goto(srv.baseUrl+'/#review');
    await clerk.waitForSelector('#minutes');
    await admin.getByRole('button',{name:'Revoke Structure access'}).click();
    await admin.waitForSelector('.adm-structure[data-grant="true"]');
    await clerk.goto(editor);
    await clerk.waitForSelector('#structure-access');
    assert.equal(await clerk.locator('.editwrap').count(),0);
    assert.equal(await tab.isVisible(),false);
    await signOutViaUi(clerk);
    await clerk.goto(editor);
    await clerk.waitForSelector('#structure-access');
    assert.equal(await clerk.locator('.editwrap').count(),0);
  } finally {
    await browser?.close();
    await srv?.close();
    await db.cleanup();
  }
});
