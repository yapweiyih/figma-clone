import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { createAppServer } from '../server.mjs';
import { createEmptyDocument, createDefaultNode } from '../src/model/schema.js';

describe('Figma Clone HTTP Server & REST API', () => {
  let server;
  let baseUrl;
  let tmpDir;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-clone-srv-test-'));
    server = createAppServer({ dataDir: tmpDir });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves health check and static assets safely', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
    const html = await indexRes.text();
    assert.match(html, /OpenFig/);

    const cssRes = await fetch(`${baseUrl}/styles/tokens.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    const schemaRes = await fetch(`${baseUrl}/src/model/schema.js`);
    assert.equal(schemaRes.status, 200);
    assert.match(schemaRes.headers.get('content-type') || '', /javascript/);

    // Path traversal checks
    const trav1 = await fetch(`${baseUrl}/src/../package.json`);
    assert.ok(trav1.status === 403 || trav1.status === 404);

    const trav2 = await fetch(`${baseUrl}/src/%2e%2e/server.mjs`);
    assert.ok(trav2.status === 403 || trav2.status === 404);

    const trav3 = await fetch(`${baseUrl}/..%2fpackage.json`);
    assert.ok(trav3.status === 403 || trav3.status === 404);
  });

  it('supports full file CRUD, sorting, duplicate, and delete', async () => {
    // Initially empty
    const list0 = await (await fetch(`${baseUrl}/api/files`)).json();
    assert.deepEqual(list0, { files: [] });

    // Create blank
    const createRes1 = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Blank Canvas' }),
    });
    assert.equal(createRes1.status, 201);
    const doc1 = await createRes1.json();
    assert.equal(doc1.name, 'Blank Canvas');
    assert.ok(doc1.id);
    assert.equal(doc1.pages.length, 1);

    // Small delay so updatedAt ordering is unambiguous
    await new Promise((r) => setTimeout(r, 15));

    // Create from template
    const createRes2 = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'mobile-app' }),
    });
    assert.equal(createRes2.status, 201);
    const doc2 = await createRes2.json();
    assert.ok(doc2.pages[0].children.length > 0);

    // Create from provided document
    const customDoc = createEmptyDocument('Custom Provided');
    customDoc.pages[0].children.push(
      createDefaultNode('RECTANGLE', { name: 'Hero Rect', x: 20, y: 30, width: 200, height: 100 })
    );
    await new Promise((r) => setTimeout(r, 15));
    const createRes3 = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: customDoc }),
    });
    assert.equal(createRes3.status, 201);
    const doc3 = await createRes3.json();
    assert.equal(doc3.name, 'Custom Provided');

    // List sorted desc by updatedAt
    const list1 = await (await fetch(`${baseUrl}/api/files`)).json();
    assert.equal(list1.files.length, 3);
    assert.equal(list1.files[0].id, doc3.id);
    assert.equal(list1.files[2].id, doc1.id);

    // Update doc1 via PUT -> bumps updatedAt to top
    await new Promise((r) => setTimeout(r, 15));
    doc1.name = 'Renamed Canvas';
    doc1.pages[0].children.push(createDefaultNode('ELLIPSE', { x: 10, y: 10, width: 80, height: 80 }));
    const putRes = await fetch(`${baseUrl}/api/files/${doc1.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc1),
    });
    assert.equal(putRes.status, 200);
    const updated1 = await putRes.json();
    assert.equal(updated1.name, 'Renamed Canvas');
    assert.equal(updated1.pages[0].children.length, 1);

    const list2 = await (await fetch(`${baseUrl}/api/files`)).json();
    assert.equal(list2.files[0].id, doc1.id);

    // Get full document
    const getRes = await fetch(`${baseUrl}/api/files/${doc1.id}`);
    assert.equal(getRes.status, 200);
    const fetched1 = await getRes.json();
    assert.equal(fetched1.name, 'Renamed Canvas');
    assert.equal(fetched1.pages[0].children[0].type, 'ELLIPSE');

    // Duplicate
    const dupRes = await fetch(`${baseUrl}/api/files/${doc1.id}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(dupRes.status, 201);
    const dupDoc = await dupRes.json();
    assert.notEqual(dupDoc.id, doc1.id);
    assert.equal(dupDoc.name, 'Renamed Canvas (Copy)');
    assert.equal(dupDoc.pages[0].children.length, 1);

    // Delete
    const delRes = await fetch(`${baseUrl}/api/files/${dupDoc.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${baseUrl}/api/files/${dupDoc.id}`);
    assert.equal(afterDel.status, 404);

    // 404 / 400 checks
    const missingRes = await fetch(`${baseUrl}/api/files/does_not_exist`);
    assert.equal(missingRes.status, 404);
    const protoIdRes = await fetch(`${baseUrl}/api/files/__proto__`);
    assert.equal(protoIdRes.status, 400);

    // X-OpenFig-Store-Id stability + lineage & expectedStoreId enforcement
    const storeIdHeader = createRes1.headers.get('x-openfig-store-id');
    assert.ok(storeIdHeader);
    assert.equal(getRes.headers.get('x-openfig-store-id'), storeIdHeader);
    const badLineagePut = await fetch(`${baseUrl}/api/files/${doc1.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Wrong Lineage',
        pages: fetched1.pages,
        revision: fetched1.revision,
        expectedLineage: 'wrong-lineage-uuid',
      }),
    });
    assert.equal(badLineagePut.status, 409);
    const badLineageBody = await badLineagePut.json();
    assert.equal(badLineageBody.currentRevision, fetched1.revision);
    assert.equal(badLineageBody.currentLineage, fetched1.lineage);

    const badStorePut = await fetch(`${baseUrl}/api/files/${doc1.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Wrong Store',
        pages: fetched1.pages,
        revision: fetched1.revision,
        expectedStoreId: 'wrong-store-uuid',
      }),
    });
    assert.equal(badStorePut.status, 409);

    // POST 409 returns currentRevision & currentLineage + X-OpenFig-Store-Id
    const post409 = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: { id: doc1.id, name: 'Dup ID', pages: fetched1.pages } }),
    });
    assert.equal(post409.status, 409);
    assert.equal(post409.headers.get('x-openfig-store-id'), storeIdHeader);
    const post409Body = await post409.json();
    assert.equal(post409Body.currentRevision, fetched1.revision);
    assert.equal(post409Body.currentLineage, fetched1.lineage);

    // Duplicate 404 also carries X-OpenFig-Store-Id
    const dup404 = await fetch(`${baseUrl}/api/files/does_not_exist/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(dup404.status, 404);
    assert.equal(dup404.headers.get('x-openfig-store-id'), storeIdHeader);
  });

  it('exports .fig, .json, and .svg and imports them back cleanly', async () => {
    // Create a rich template file to export
    const createRes = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'design-system', name: 'Exportable Kit' }),
    });
    assert.equal(createRes.status, 201);
    const orig = await createRes.json();

    // Export .fig binary archive
    const figRes = await fetch(`${baseUrl}/api/files/${orig.id}/export?format=fig`);
    assert.equal(figRes.status, 200);
    assert.match(figRes.headers.get('content-disposition') || '', /attachment; filename="Exportable_Kit\.fig"/);
    const figBytes = new Uint8Array(await figRes.arrayBuffer());
    // ZIP magic bytes PK\x03\x04
    assert.equal(figBytes[0], 0x50);
    assert.equal(figBytes[1], 0x4b);
    assert.equal(figBytes[2], 0x03);
    assert.equal(figBytes[3], 0x04);

    // Export .json
    const jsonRes = await fetch(`${baseUrl}/api/files/${orig.id}/export?format=json`);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get('content-disposition') || '', /attachment; filename="Exportable_Kit\.json"/);
    const exportedJson = await jsonRes.json();
    assert.equal(exportedJson.name, 'Exportable Kit');

    // Export .svg
    const svgRes = await fetch(`${baseUrl}/api/files/${orig.id}/export?format=svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-disposition') || '', /attachment; filename="Exportable_Kit\.svg"/);
    const svgText = await svgRes.text();
    assert.match(svgText, /<svg[\s\S]*<\/svg>/);

    // Invalid export format
    const badFmt = await fetch(`${baseUrl}/api/files/${orig.id}/export?format=exe`);
    assert.equal(badFmt.status, 400);

    // Re-import .fig via raw binary body + x-file-name header
    const impFigRes = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-name': 'roundtrip.fig',
      },
      body: figBytes,
    });
    assert.equal(impFigRes.status, 201);
    const impFigData = await impFigRes.json();
    assert.ok(impFigData.document.id);
    assert.notEqual(impFigData.document.id, orig.id);
    assert.equal(impFigData.format, 'fig-zip');
    assert.ok(Array.isArray(impFigData.warnings));
    assert.ok(impFigData.document.pages[0].children.length >= 1);

    // Import SVG via JSON base64 payload
    const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120">
      <rect x="10" y="10" width="100" height="80" rx="8" fill="#0D99FF" />
      <circle cx="170" cy="60" r="35" fill="#14AE5C" />
    </svg>`;
    const impSvgRes = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'badge.svg',
        base64: Buffer.from(sampleSvg, 'utf8').toString('base64'),
      }),
    });
    assert.equal(impSvgRes.status, 201);
    const impSvgData = await impSvgRes.json();
    assert.equal(impSvgData.format, 'svg');
    assert.ok(impSvgData.document.pages[0].children.length >= 2);

    // Import Figma REST JSON via text payload
    const restJson = {
      name: 'REST File',
      document: {
        id: '0:0',
        type: 'DOCUMENT',
        children: [
          {
            id: '0:1',
            name: 'Page 1',
            type: 'CANVAS',
            children: [
              {
                id: '1:2',
                name: 'Card',
                type: 'RECTANGLE',
                absoluteBoundingBox: { x: 10, y: 20, width: 140, height: 90 },
                fills: [{ type: 'SOLID', color: { r: 0.05, g: 0.6, b: 1, a: 1 } }],
              },
            ],
          },
        ],
      },
    };
    const impJsonRes = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'rest-export.json',
        text: JSON.stringify(restJson),
      }),
    });
    assert.equal(impJsonRes.status, 201);
    const impJsonData = await impJsonRes.json();
    assert.equal(impJsonData.format, 'json');
    assert.equal(impJsonData.document.pages[0].children[0].name, 'Card');

    // Static assets coverage for UI modules & codec/editor
    for (const assetPath of [
      '/app.js',
      '/services/storage.js',
      '/services/syncManager.js',
      '/styles/app.css',
      '/components/homeView.js',
      '/components/layersPanel.js',
      '/components/inspector.js',
      '/components/colorPicker.js',
      '/components/commentsPopover.js',
      '/src/io/figCodec.js',
      '/src/editor/history.js',
      '/src/editor/renderer.js',
      '/src/editor/interaction.js',
    ]) {
      const r = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(r.status, 200, `Expected 200 for ${assetPath}`);
    }

    // Error handling checks
    const emptyImp = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'x-file-name': 'empty.fig' },
      body: new Uint8Array(0),
    });
    assert.equal(emptyImp.status, 400);

    const badPut = await fetch(`${baseUrl}/api/files/nonexistent_id`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'X', pages: [{ id: 'p1', name: 'Page 1', children: [] }] }),
    });
    assert.equal(badPut.status, 404);

    const badDel = await fetch(`${baseUrl}/api/files/nonexistent_id`, { method: 'DELETE' });
    assert.equal(badDel.status, 404);

    const badId = await fetch(`${baseUrl}/api/files/bad..id!`);
    assert.equal(badId.status, 400);
  });

  it('enforces security headers, Host/Origin/415, 413, 400 corrupt import/page-wipe, 409 conflicts, concurrent PUT serialization, and /favicon.ico', async () => {
    const port = server.address().port;

    // Security headers & /favicon.ico
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(homeRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(homeRes.headers.get('content-security-policy') || '', /default-src 'self'/);

    const favRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get('content-type') || '', /image\/svg\+xml/);

    // Cross-origin & foreign Host blocked (403)
    const crossOriginStatus = await new Promise((resolve, reject) => {
      const rq = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/files',
          headers: {
            host: 'evil.example',
            origin: 'http://evil.example',
            'content-type': 'text/plain',
          },
        },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        }
      );
      rq.on('error', reject);
      rq.end('{"name":"csrf"}');
    });
    assert.equal(crossOriginStatus, 403);

    // Non-JSON Content-Type rejected on JSON routes (415)
    const plainRes = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"name":"nope"}',
    });
    assert.equal(plainRes.status, 415);

    // Corrupt .fig import rejected with 400 instead of saving empty file
    const corruptFigRes = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-name': 'corrupt.fig',
      },
      body: Buffer.from('fig-kiwi\x0f\x00\x00\x00\x05\x00\x00\x00corrupt', 'latin1'),
    });
    assert.equal(corruptFigRes.status, 400);

    // Create a template doc to test page-wiping PUT, 409 conflicts, concurrent writes, and 413
    const mkRes = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'dashboard' }),
    });
    assert.equal(mkRes.status, 201);
    const doc = await mkRes.json();
    assert.equal(doc.revision, 1);
    const origChildCount = doc.pages[0].children.length;

    // 400 on page-wiping PUT ({ name })
    const wipeRes = await fetch(`${baseUrl}/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'wiped' }),
    });
    assert.equal(wipeRes.status, 400);
    const intactDoc = await (await fetch(`${baseUrl}/api/files/${doc.id}`)).json();
    assert.equal(intactDoc.pages[0].children.length, origChildCount);

    // 409 on POST with existing document ID
    const dupIdRes = await fetch(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: { id: doc.id, name: 'Clobber', pages: doc.pages } }),
    });
    assert.equal(dupIdRes.status, 409);

    // Overlapping out-of-order PUTs + monotonic revision conflict (409)
    const slowPutPromise = new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ ...doc, name: 'OLDER EDIT' }));
      const rq = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'PUT',
          path: `/api/files/${doc.id}`,
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
          },
        },
        (r) => {
          r.resume();
          r.on('end', () => resolve(r.statusCode));
        }
      );
      rq.on('error', reject);
      rq.write(body.subarray(0, 40));
      setTimeout(() => rq.end(body.subarray(40)), 180);
    });
    await new Promise((r) => setTimeout(r, 30));
    const fastPutRes = await fetch(`${baseUrl}/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...doc, name: 'NEWER EDIT' }),
    });
    assert.equal(fastPutRes.status, 200);
    const fastUpdated = await fastPutRes.json();
    assert.equal(fastUpdated.revision, 2);

    const slowStatus = await slowPutPromise;
    assert.equal(slowStatus, 409);

    const finalOrdered = await (await fetch(`${baseUrl}/api/files/${doc.id}`)).json();
    assert.equal(finalOrdered.name, 'NEWER EDIT');
    assert.equal(finalOrdered.revision, 2);

    // Concurrent PUT race (50 parallel PUTs without stale revision -> zero 500s, zero JSON corruption, zero leftover .tmp)
    const concurrentStatuses = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        fetch(`${baseUrl}/api/files/${doc.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `Concurrent_${i}`,
            pages: finalOrdered.pages,
          }),
        }).then((r) => r.status)
      )
    );
    assert.ok(concurrentStatuses.every((s) => s === 200));
    const diskJson = JSON.parse(await fs.readFile(path.join(tmpDir, `${doc.id}.json`), 'utf8'));
    assert.equal(diskJson.revision, 52);
    const leftoverTmp = (await fs.readdir(tmpDir)).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftoverTmp.length, 0);

    // 413 Payload Too Large (> 64 MiB) returns 413 cleanly without connection reset
    const tooBigStatus = await new Promise((resolve, reject) => {
      const rq = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'PUT',
          path: `/api/files/${doc.id}`,
          headers: {
            'content-type': 'application/json',
            'content-length': 65 * 1024 * 1024,
          },
        },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        }
      );
      rq.on('error', reject);
      rq.end();
    });
    assert.equal(tooBigStatus, 413);

    // 409 Conflict returns currentRevision and recovery PUT with expectedRevision succeeds
    const stalePut = await fetch(`${baseUrl}/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Stale client edit',
        pages: finalOrdered.pages,
        revision: 1,
      }),
    });
    assert.equal(stalePut.status, 409);
    const staleBody = await stalePut.json();
    assert.equal(staleBody.currentRevision, 52);

    const recoveredPut = await fetch(`${baseUrl}/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Recovered client edit',
        pages: finalOrdered.pages,
        expectedRevision: staleBody.currentRevision,
      }),
    });
    assert.equal(recoveredPut.status, 200);
    const recoveredDoc = await recoveredPut.json();
    assert.equal(recoveredDoc.name, 'Recovered client edit');
    assert.equal(recoveredDoc.revision, 53);

    // Concurrent imports of identical native JSON doc ID never collide or overwrite
    const sharedNativeDoc = createEmptyDocument('Shared Native');
    sharedNativeDoc.id = 'same_native_id_collision_test';
    const importPayload = JSON.stringify({
      fileName: 'shared.json',
      text: JSON.stringify(sharedNativeDoc),
    });
    const parallelImports = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${baseUrl}/api/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: importPayload,
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    );
    assert.ok(parallelImports.every((x) => x.status === 201));
    const importedIds = new Set(parallelImports.map((x) => x.body.document.id));
    assert.equal(importedIds.size, 10);
    assert.ok(!importedIds.has('same_native_id_collision_test'));
  });

  const sendHttpReq = (targetPort, method, reqPath, headers, body = null) =>
    new Promise((resolve, reject) => {
      const rq = http.request(
        { host: '127.0.0.1', port: targetPort, method, path: reqPath, headers },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () =>
            resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') })
          );
        }
      );
      rq.on('error', reject);
      if (body) rq.write(body);
      rq.end();
    });

  it('supports Cloud Run *.run.app same-origin requests while blocking cross-service CSRF and foreign hosts', async () => {
    const crTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfig-cr-test-'));
    const crServer = createAppServer({
      dataDir: crTmpDir,
      trustCloudRun: true,
      allowedHosts: 'design.example.com',
    });
    await new Promise((resolve) => crServer.listen(0, '127.0.0.1', resolve));
    const crPort = crServer.address().port;

    try {
      const healthOk = await sendHttpReq(crPort, 'GET', '/api/health', {
        host: 'openfig-abc123-uc.a.run.app',
      });
      assert.equal(healthOk.status, 200);

      const sameOriginPost = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        {
          host: 'openfig-abc123-uc.a.run.app',
          origin: 'https://openfig-abc123-uc.a.run.app',
          'content-type': 'application/json',
        },
        JSON.stringify({ name: 'Cloud Run File' })
      );
      assert.equal(sameOriginPost.status, 201);

      const customHostPost = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        {
          host: 'design.example.com',
          origin: 'https://design.example.com',
          'content-type': 'application/json',
        },
        JSON.stringify({ name: 'Custom Host File' })
      );
      assert.equal(customHostPost.status, 201);

      // Cross-Cloud-Run-service CSRF must be blocked (different *.run.app origin)
      const crossRunApp = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        {
          host: 'openfig-abc123-uc.a.run.app',
          origin: 'https://attacker-xyz.a.run.app',
          'content-type': 'application/json',
        },
        JSON.stringify({ name: 'CSRF' })
      );
      assert.equal(crossRunApp.status, 403);

      // Unlisted foreign host must be blocked
      const foreignHost = await sendHttpReq(crPort, 'GET', '/api/health', {
        host: 'evil.example.net',
      });
      assert.equal(foreignHost.status, 403);
    } finally {
      await new Promise((resolve) => crServer.close(resolve));
      await fs.rm(crTmpDir, { recursive: true, force: true });
    }
  });

  it('allows gcloud run services proxy loopback HTTP origins only with Sec-Fetch-Site: same-origin', async () => {
    const crTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfig-cr-proxy-test-'));
    const crServer = createAppServer({
      dataDir: crTmpDir,
      trustCloudRun: true,
      allowedHosts: 'design.example.com',
    });
    await new Promise((resolve) => crServer.listen(0, '127.0.0.1', resolve));
    const crPort = crServer.address().port;

    const noTrustTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfig-no-trust-test-'));
    const noTrustServer = createAppServer({
      dataDir: noTrustTmpDir,
      trustCloudRun: false,
      allowedHosts: 'openfig-abc.a.run.app',
    });
    await new Promise((resolve) => noTrustServer.listen(0, '127.0.0.1', resolve));
    const noTrustPort = noTrustServer.address().port;

    const prevHostEnv = process.env.HOST;

    try {
      const RUN_HOST = 'openfig-abc.a.run.app';
      const proxyHeaders = {
        host: RUN_HOST,
        origin: 'http://127.0.0.1:8080',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      };

      // Full proxied user journey across all write endpoints + persistence checks
      const proxyCreate = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        proxyHeaders,
        JSON.stringify({ name: 'Proxied File' })
      );
      assert.equal(proxyCreate.status, 201);
      const createdId = JSON.parse(proxyCreate.body).id;

      // Case-insensitive Sec-Fetch-Site and localhost / *.cloud.run
      const proxyPut = await sendHttpReq(
        crPort,
        'PUT',
        `/api/files/${createdId}`,
        {
          host: 'openfig-abc.cloud.run',
          origin: 'http://localhost:8080',
          'sec-fetch-site': 'Same-Origin',
          'content-type': 'application/json',
        },
        JSON.stringify({ name: 'Proxied Updated', pages: [{ id: 'p1', name: 'P1', children: [] }] })
      );
      assert.equal(proxyPut.status, 200);

      const getUpdated = await sendHttpReq(crPort, 'GET', `/api/files/${createdId}`, {
        host: RUN_HOST,
      });
      assert.equal(getUpdated.status, 200);
      assert.equal(JSON.parse(getUpdated.body).name, 'Proxied Updated');

      const proxyDup = await sendHttpReq(
        crPort,
        'POST',
        `/api/files/${createdId}/duplicate`,
        proxyHeaders,
        '{}'
      );
      assert.equal(proxyDup.status, 201);
      const dupId = JSON.parse(proxyDup.body).id;
      assert.notEqual(dupId, createdId);

      const proxyImport = await sendHttpReq(
        crPort,
        'POST',
        '/api/import',
        {
          host: RUN_HOST,
          origin: 'http://127.0.0.1:8080',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/octet-stream',
          'x-file-name': 'proxy-import.svg',
        },
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>'
      );
      assert.equal(proxyImport.status, 201);
      const importedId = JSON.parse(proxyImport.body).id;

      const listBeforeDelete = await sendHttpReq(crPort, 'GET', '/api/files', { host: RUN_HOST });
      assert.equal(JSON.parse(listBeforeDelete.body).files.length, 3);

      const proxyIpv6Delete = await sendHttpReq(crPort, 'DELETE', `/api/files/${createdId}`, {
        host: RUN_HOST,
        origin: 'http://[::1]:8080',
        'sec-fetch-site': 'same-origin',
      });
      assert.equal(proxyIpv6Delete.status, 200);

      const getDeleted = await sendHttpReq(crPort, 'GET', `/api/files/${createdId}`, {
        host: RUN_HOST,
      });
      assert.equal(getDeleted.status, 404);

      // Pin every guard condition with negative security cases (all 403 except malformed Host 400)
      const negativeCases = [
        {
          label: 'Sec-Fetch-Site: same-site',
          headers: { ...proxyHeaders, 'sec-fetch-site': 'same-site' },
        },
        {
          label: 'Sec-Fetch-Site: cross-site',
          headers: { ...proxyHeaders, 'sec-fetch-site': 'cross-site' },
        },
        {
          label: 'Sec-Fetch-Site: none',
          headers: { ...proxyHeaders, 'sec-fetch-site': 'none' },
        },
        {
          label: 'duplicate Sec-Fetch-Site',
          headers: { ...proxyHeaders, 'sec-fetch-site': 'cross-site, same-origin' },
        },
        {
          label: 'missing Sec-Fetch-Site',
          headers: { host: RUN_HOST, origin: 'http://127.0.0.1:8080', 'content-type': 'application/json' },
        },
        {
          label: 'non-loopback evil Origin',
          headers: { ...proxyHeaders, origin: 'http://evil.com' },
        },
        {
          label: 'allowlisted *.run.app http Origin (non-loopback)',
          headers: { ...proxyHeaders, origin: 'http://attacker-xyz.a.run.app' },
        },
        {
          label: 'allowlisted custom domain Origin (non-loopback)',
          headers: { ...proxyHeaders, origin: 'http://design.example.com' },
        },
        {
          label: 'custom domain Host with loopback Origin',
          headers: { ...proxyHeaders, host: 'design.example.com' },
        },
        {
          label: 'loopback Host port mismatch under trustCloudRun',
          headers: { ...proxyHeaders, host: '127.0.0.1:8080', origin: 'http://127.0.0.1:3000' },
        },
        {
          label: 'Cloud Run Host with unexpected non-443 port',
          headers: { ...proxyHeaders, host: `${RUN_HOST}:9999` },
        },
        {
          label: 'trustCloudRun: false even when *.run.app is in allowedHosts',
          port: noTrustPort,
          headers: proxyHeaders,
        },
        {
          label: 'non-http loopback Origin (https://127.0.0.1:8080)',
          headers: { ...proxyHeaders, origin: 'https://127.0.0.1:8080' },
        },
        {
          label: 'loopback lookalike 127.0.0.2',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.2:8080' },
        },
        {
          label: 'subdomain localhost lookalike',
          headers: { ...proxyHeaders, origin: 'http://sub.localhost:8080' },
        },
        {
          label: 'Origin: null',
          headers: { ...proxyHeaders, origin: 'null' },
        },
        {
          label: 'invalid Origin URL',
          headers: { ...proxyHeaders, origin: 'not-a-valid-url' },
        },
        {
          label: 'Origin with subpath',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.1:8080/subpath' },
        },
        {
          label: 'Origin with trailing slash',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.1:8080/' },
        },
        {
          label: 'Origin with query',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.1:8080?x=1' },
        },
        {
          label: 'Origin with hash',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.1:8080#x' },
        },
        {
          label: 'Origin with user:pass',
          headers: { ...proxyHeaders, origin: 'http://u:p@127.0.0.1:8080' },
        },
        {
          label: 'Origin with user@',
          headers: { ...proxyHeaders, origin: 'http://u@127.0.0.1:8080' },
        },
        {
          label: 'Origin with shorthand IPv4 127.1',
          headers: { ...proxyHeaders, origin: 'http://127.1:8080' },
        },
        {
          label: 'Origin with port 0',
          headers: { ...proxyHeaders, origin: 'http://127.0.0.1:0' },
        },
      ];

      for (const tc of negativeCases) {
        const res = await sendHttpReq(
          tc.port || crPort,
          'POST',
          '/api/files',
          tc.headers,
          JSON.stringify({ name: 'Blocked' })
        );
        assert.equal(res.status, 403, `Expected 403 for ${tc.label}, got ${res.status}`);
      }

      // Malformed Host with userinfo must be rejected with 400
      const malformedHost = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        { ...proxyHeaders, host: `evil@${RUN_HOST}` },
        JSON.stringify({ name: 'Blocked' })
      );
      assert.equal(malformedHost.status, 400);

      // HOST env var hostname is local but MUST NOT qualify as a loopback proxy origin
      process.env.HOST = '192.168.7.7';
      const envHostRes = await sendHttpReq(
        crPort,
        'POST',
        '/api/files',
        { ...proxyHeaders, origin: 'http://192.168.7.7:8080' },
        JSON.stringify({ name: 'Blocked Env Host' })
      );
      assert.equal(envHostRes.status, 403);

      // Same-site proxy requests must be blocked on all remaining write endpoints too
      for (const [m, p] of [
        ['POST', `/api/files/${dupId}/duplicate`],
        ['POST', '/api/import'],
        ['PUT', `/api/files/${dupId}`],
        ['DELETE', `/api/files/${importedId}`],
      ]) {
        const r = await sendHttpReq(
          crPort,
          m,
          p,
          { ...proxyHeaders, 'sec-fetch-site': 'same-site' },
          '{}'
        );
        assert.equal(r.status, 403, `Expected 403 on ${m} ${p} for same-site`);
      }

      // Ensure none of the blocked writes created or deleted stored files
      const listAfterBlocked = await sendHttpReq(crPort, 'GET', '/api/files', { host: RUN_HOST });
      assert.equal(JSON.parse(listAfterBlocked.body).files.length, 2);
    } finally {
      if (prevHostEnv === undefined) delete process.env.HOST;
      else process.env.HOST = prevHostEnv;
      await new Promise((resolve) => crServer.close(resolve));
      await new Promise((resolve) => noTrustServer.close(resolve));
      await fs.rm(crTmpDir, { recursive: true, force: true });
      await fs.rm(noTrustTmpDir, { recursive: true, force: true });
    }
  });

  it('falls back cleanly when fs.link is unsupported (e.g. Cloud Storage FUSE DATA_DIR)', async () => {
    const fuseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfig-fuse-test-'));
    const origLink = fs.link;
    fs.link = async () => {
      const err = new Error('Operation not supported');
      err.code = 'ENOSYS';
      throw err;
    };
    const fuseServer = createAppServer({ dataDir: fuseDir });
    await new Promise((resolve) => fuseServer.listen(0, '127.0.0.1', resolve));
    const fusePort = fuseServer.address().port;
    try {
      const h = await fetch(`http://127.0.0.1:${fusePort}/api/health`);
      assert.equal(h.status, 200);
      const storeId1 = h.headers.get('x-openfig-store-id');
      assert.ok(storeId1);

      const list = await fetch(`http://127.0.0.1:${fusePort}/api/files`);
      assert.equal(list.status, 200);
      assert.equal(list.headers.get('x-openfig-store-id'), storeId1);
    } finally {
      fs.link = origLink;
      await new Promise((resolve) => fuseServer.close(resolve));
      await fs.rm(fuseDir, { recursive: true, force: true });
    }
  });
});
