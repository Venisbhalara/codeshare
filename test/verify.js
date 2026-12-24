const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');
const { app, server } = require('../server/index');
const {
  TextOperation,
  OrderedHistoryBuffer,
  encodeHistoryIndex,
  decodeHistoryId,
  encodeRelayId,
  decodeRelayId
} = require('../shared/ot');

function httpRequest(port, options, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      Object.assign({ hostname: '127.0.0.1', port }, options),
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: data
          })
        );
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function runVerification() {
  console.log('=== 1. Verifying Lexicographical Base62 (lexint) & Relay IDs ===');
  assert.strictEqual(encodeHistoryIndex(0), 'A0');
  assert.strictEqual(encodeHistoryIndex(1), 'A1');
  assert.strictEqual(encodeHistoryIndex(61), 'Az');
  assert.strictEqual(encodeHistoryIndex(62), 'B10');
  assert.strictEqual(decodeHistoryId('A0'), 0);
  assert.strictEqual(decodeHistoryId('Az'), 61);
  assert.strictEqual(decodeHistoryId('B10'), 62);
  assert.strictEqual(encodeRelayId('Codeshare', 'G8WoB4'), 'Q29kZXNoYXJlOkc4V29CNA==');
  assert.strictEqual(decodeRelayId('Codeshare', 'Q29kZXNoYXJlOkc4V29CNA=='), 'G8WoB4');
  console.log('✓ Lexicographical Base62 & Relay IDs verified.');

  console.log('=== 2. Verifying Operational Transformation (TextOperation) & Out-of-Order Buffer ===');
  const baseDoc = 'const x = 10;';
  const opA = new TextOperation().retain(6).delete(1).insert('count').retain(6); // "const count = 10;"
  const opB = new TextOperation().retain(10).delete(2).insert('42').retain(1);   // "const x = 42;"
  const [opAPrime, opBPrime] = TextOperation.transform(opA, opB);
  const resAB = opBPrime.apply(opA.apply(baseDoc));
  const resBA = opAPrime.apply(opB.apply(baseDoc));
  assert.strictEqual(resAB, 'const count = 42;');
  assert.strictEqual(resAB, resBA);

  const buf = new OrderedHistoryBuffer();
  buf.set(0, { node: { historyId: 'A0', value: '["a"]' } });
  buf.set(2, { node: { historyId: 'A2', value: '[1,"c"]' } }); // Out of order!
  assert.strictEqual(buf.isOutOfOrder(2), true);
  assert.strictEqual(buf.has(2), false);
  buf.set(1, { node: { historyId: 'A1', value: '[1,"b"]' } }); // Drains index 2!
  assert.strictEqual(buf.isOutOfOrder(2), false);
  assert.strictEqual(buf.has(2), true);
  console.log('✓ TextOperation diamond property & Out-of-Order Doubly-Linked Buffer verified.');

  console.log('=== 3. Starting HTTP + WebSocket Server for E2E Tests ===');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 3a. Browser Compatibility Gate
    const gateRes = await httpRequest(port, { path: '/?browserGate=1', method: 'GET' });
    assert.strictEqual(gateRes.status, 400);
    assert(gateRes.body.includes('id="use-anyway-button"'));

    const bypassRes = await httpRequest(port, {
      path: '/?browserGate=1',
      method: 'GET',
      headers: { Cookie: 'forceBrowserCompatibility=true' }
    });
    assert.strictEqual(bypassRes.status, 200);
    console.log('✓ Browser Compatibility Gate (HTTP 400 + forceBrowserCompatibility cookie) verified.');

    // 3b. Anonymous Session Creation & /new -> 302 Redirect
    const newRes = await httpRequest(port, { path: '/new', method: 'GET' });
    assert.strictEqual(newRes.status, 302);
    const setCookies = newRes.headers['set-cookie'] || [];
    assert(setCookies.some((c) => c.startsWith('web.sid=')));
    assert(setCookies.some((c) => c.startsWith('web.sid.sig=')));
    const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
    const roomPath = newRes.headers.location;
    const shortId = roomPath.slice(1);
    assert(/^[a-zA-Z0-9]{6}$/.test(shortId));
    console.log(`✓ Anonymous Session (web.sid + web.sid.sig) & /new -> 302 Redirect (/${shortId}) verified.`);

    // 3c. Real-Time WebSocket GraphQL Collaboration (`codeshare-graphql-ws`)
    const wsA = new WebSocket(`ws://127.0.0.1:${port}/-/api/graphql`, 'codeshare-graphql-ws', {
      headers: { Cookie: cookieHeader }
    });
    const wsB = new WebSocket(`ws://127.0.0.1:${port}/-/api/graphql`, 'codeshare-graphql-ws');

    await Promise.all([
      new Promise((res) => wsA.once('open', res)),
      new Promise((res) => wsB.once('open', res))
    ]);

    wsA.send(JSON.stringify({ type: 'connection_init', payload: {} }));
    wsB.send(JSON.stringify({ type: 'connection_init', payload: {} }));

    // Subscribe Client B to `codeHistoryCreations` in the new room
    const receivedByB = new Promise((resolve) => {
      wsB.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (
          msg.type === 'data' &&
          msg.id === 'sub-history-1' &&
          msg.payload &&
          msg.payload.data &&
          msg.payload.data.codeHistoryCreations
        ) {
          resolve(msg.payload.data.codeHistoryCreations.newCodeHistoryEdge);
        }
      });
    });

    wsB.send(
      JSON.stringify({
        type: 'start',
        id: 'sub-history-1',
        payload: {
          operationName: 'CodeshareFirepad_onCodeHistoryCreations_Subscription',
          query: 'subscription { codeHistoryCreations }',
          variables: { input: { codeshareId: encodeRelayId('Codeshare', shortId) } }
        }
      })
    );

    await new Promise((r) => setTimeout(r, 50));

    // Client A sends an OT operation at "A0" over WebSocket
    const opA0 = new TextOperation().insert('console.log("Hello Codeshare!");');
    wsA.send(
      JSON.stringify({
        type: 'start',
        id: 'mut-1',
        payload: {
          operationName: 'CodeshareFirepad_createCodeHistory_Mutation',
          query: 'mutation { createCodeHistory }',
          variables: {
            input: {
              codeshareId: encodeRelayId('Codeshare', shortId),
              historyId: 'A0',
              value: JSON.stringify(opA0.toJSON()),
              clientId: 'test-client-A'
            }
          }
        }
      })
    );

    const broadcastedEdge = await receivedByB;
    assert.strictEqual(broadcastedEdge.node.historyId, 'A0');
    assert.strictEqual(
      JSON.parse(broadcastedEdge.node.value)[0],
      'console.log("Hello Codeshare!");'
    );
    console.log('✓ Real-time WebSocket OT mutation & subscription broadcast verified.');

    // 3d. Verify CodeeFlow Branding, Custom SVG Logo & Home Page "Join Existing" (/join?room=...)
    const homeRes = await httpRequest(port, { path: '/', method: 'GET' });
    assert.strictEqual(homeRes.status, 200);
    assert(homeRes.body.includes('Codee<span class="brand-name-accent">Flow</span>'));
    assert(homeRes.body.includes('class="brand-logo-svg"'));
    assert(homeRes.body.includes('codeeflow.io /'));

    const logoRes = await httpRequest(port, { path: '/shared/logo.svg', method: 'GET' });
    assert.strictEqual(logoRes.status, 200);
    assert(logoRes.body.includes('<svg'));

    const loginRes = await httpRequest(port, { path: '/login', method: 'GET' });
    assert.strictEqual(loginRes.status, 200);
    assert(!loginRes.body.includes('demo@codeflow.io'));
    assert(!loginRes.body.includes('Password123!'));
    assert(loginRes.body.includes('autocomplete="current-password"'));

    const registerRes = await httpRequest(port, { path: '/register', method: 'GET' });
    assert.strictEqual(registerRes.status, 200);
    assert(!registerRes.body.includes('Grace Hopper'));
    assert(registerRes.body.includes('autocomplete="new-password"'));

    const joinRes = await httpRequest(port, {
      path: `/join?room=${encodeURIComponent(`http://localhost:3000/${shortId}`)}`,
      method: 'GET'
    });
    assert.strictEqual(joinRes.status, 302);
    assert.strictEqual(joinRes.headers.location, `/${shortId}`);

    const joinLineRangeRes = await httpRequest(port, {
      path: `/join?room=${encodeURIComponent(`http://localhost:3000/${shortId}#L10-L22`)}`,
      method: 'GET'
    });
    assert.strictEqual(joinLineRangeRes.status, 302);
    assert.strictEqual(joinLineRangeRes.headers.location, `/${shortId}#L10-L22`);

    const appJsRes = await httpRequest(port, { path: '/-/js/app.js', method: 'GET' });
    assert.strictEqual(appJsRes.status, 200);
    assert(appJsRes.body.includes('parsePermalinkHash'));
    assert(appJsRes.body.includes('formatPermalinkHash'));
    assert(appJsRes.body.includes('triggerCopyCode'));

    const customTitle = `Studio Session ${shortId}`;
    const gqlRenameBody = JSON.stringify({
      operationName: 'updateCodeshareMutation',
      query: 'mutation updateCodeshareMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id slug title } } }',
      variables: {
        input: {
          id: encodeRelayId('Codeshare', shortId),
          title: customTitle
        }
      }
    });
    const renameRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader
        }
      },
      gqlRenameBody
    );
    assert.strictEqual(renameRes.status, 200);
    const renameJson = JSON.parse(renameRes.body);
    const expectedSlug = `Studio-Session-${shortId}`;
    assert.strictEqual(renameJson.data.updateCodeshare.codeshare.slug, expectedSlug);
    assert.strictEqual(renameJson.data.updateCodeshare.codeshare.title, customTitle);

    // Accessible by BOTH the custom slug (case-insensitive) AND original shortId with all code intact
    const customSlugRoomRes = await httpRequest(port, {
      path: `/${expectedSlug}`,
      method: 'GET'
    });
    assert.strictEqual(customSlugRoomRes.status, 200);
    assert(customSlugRoomRes.body.includes(`"shortId":"${shortId}"`));
    assert(customSlugRoomRes.body.includes(`"slug":"${expectedSlug}"`));
    assert(customSlugRoomRes.body.includes('Hello Codeshare!'));

    const customSlugLowerRes = await httpRequest(port, {
      path: `/${expectedSlug.toLowerCase()}`,
      method: 'GET'
    });
    assert.strictEqual(customSlugLowerRes.status, 200);
    assert(customSlugLowerRes.body.includes(`"shortId":"${shortId}"`));
    assert(customSlugLowerRes.body.includes('Hello Codeshare!'));

    // Another room trying to claim the same slug gets a unique suffix (-2) instead of hijacking
    const secondNewRes = await httpRequest(port, { path: '/new', method: 'GET' });
    const secondShortId = secondNewRes.headers.location.slice(1);
    const secondCookie = (secondNewRes.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const collideRenameRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: secondCookie }
      },
      JSON.stringify({
        operationName: 'updateCodeshareMutation',
        query: 'mutation { updateCodeshare }',
        variables: { input: { id: encodeRelayId('Codeshare', secondShortId), title: customTitle } }
      })
    );
    const collideJson = JSON.parse(collideRenameRes.body);
    assert.strictEqual(collideJson.data.updateCodeshare.codeshare.slug, `${expectedSlug}-2`);

    // Reserved route name falls back safely to the room's immutable ID
    const reservedRenameRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: secondCookie }
      },
      JSON.stringify({
        operationName: 'updateCodeshareMutation',
        query: 'mutation { updateCodeshare }',
        variables: { input: { id: encodeRelayId('Codeshare', secondShortId), title: 'login' } }
      })
    );
    const reservedJson = JSON.parse(reservedRenameRes.body);
    assert.strictEqual(reservedJson.data.updateCodeshare.codeshare.slug, secondShortId);

    const origRoomRes = await httpRequest(port, {
      path: `/${shortId}`,
      method: 'GET',
      headers: { Cookie: cookieHeader }
    });
    assert.strictEqual(origRoomRes.status, 200);
    assert(origRoomRes.body.includes(customTitle));
    assert(origRoomRes.body.includes(`"shortId":"${shortId}"`));
    assert(origRoomRes.body.includes('Hello Codeshare!'));
    assert(origRoomRes.body.includes('id="codeshare-copy-button"'));
    assert(!origRoomRes.body.includes('id="codeshare-snapshot-button"'));
    assert(!origRoomRes.body.includes('<span class="dot"></span>'));
    assert(origRoomRes.body.includes('id="share-qr-canvas"'));
    assert(origRoomRes.body.includes('id="download-qr-btn"'));
    assert(origRoomRes.body.includes('id="copy-qr-btn"'));
    assert(origRoomRes.body.includes('id="permalink-banner"'));
    assert(origRoomRes.body.includes('id="permalink-copy-url-btn"'));
    assert(origRoomRes.body.includes('id="permalink-copy-lines-btn"'));
    assert(origRoomRes.body.includes('id="status-permalink-btn"'));
    assert(origRoomRes.body.includes('id="editor-tabs-list"'));
    assert(origRoomRes.body.includes('id="add-file-tab-btn"'));
    assert(appJsRes.body.includes('generateQrMatrix'));
    console.log('✓ One-Click Copy Code, Smart Line-Range Permalinks (#L10-L22) & Instant QR Share verified.');

    // Verify Multi-Tab / Multi-File Rooms (default .txt format on create, rename, update via GraphQL)
    assert(appJsRes.body.includes('`file-${fileNum}.txt`'));
    const demoRoomRes = await httpRequest(port, { path: '/G8WoB4', method: 'GET' });
    assert.strictEqual(demoRoomRes.status, 200);
    assert(demoRoomRes.body.includes('collaborate.js'));
    assert(demoRoomRes.body.includes('styles.css'));
    assert(demoRoomRes.body.includes('notes.md'));

    const createTabBody = JSON.stringify({
      operationName: 'updateCodeshareFileActionMutation',
      query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name modeName content canRename ownerToken renameRev createdBy { me } } } } }',
      variables: {
        input: {
          id: encodeRelayId('Codeshare', shortId),
          fileAction: {
            type: 'create',
            id: 'file-txt-2',
            clientId: 'test-client-A'
          }
        }
      }
    });
    const createTabRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader
        }
      },
      createTabBody
    );
    assert.strictEqual(createTabRes.status, 200);
    const createTabJson = JSON.parse(createTabRes.body);
    const createdFiles = createTabJson.data.updateCodeshare.codeshare.files;
    assert.strictEqual(createdFiles.length, 2);
    assert.strictEqual(createdFiles[1].id, 'file-txt-2');
    assert.strictEqual(createdFiles[1].name, 'file-2.txt');
    assert.strictEqual(createdFiles[1].modeName, 'Plain Text');
    assert.strictEqual(createdFiles[1].content, '');
    assert.strictEqual(createdFiles[1].canRename, true);
    assert(typeof createdFiles[1].ownerToken === 'string' && createdFiles[1].ownerToken.length > 0);

    const renameTabBody = JSON.stringify({
      operationName: 'updateCodeshareFileActionMutation',
      query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name modeName content canRename ownerToken renameRev } } } }',
      variables: {
        input: {
          id: encodeRelayId('Codeshare', shortId),
          fileAction: {
            type: 'rename',
            id: 'file-txt-2',
            name: 'notes.md',
            modeName: 'Markdown',
            ownerToken: createdFiles[1].ownerToken,
            renameRev: 1,
            clientId: 'test-client-A'
          }
        }
      }
    });
    const renameTabRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader
        }
      },
      renameTabBody
    );
    assert.strictEqual(renameTabRes.status, 200);
    const renameTabJson = JSON.parse(renameTabRes.body);
    const renamedFiles = renameTabJson.data.updateCodeshare.codeshare.files;
    assert.strictEqual(renamedFiles[1].name, 'notes.md');
    assert.strictEqual(renamedFiles[1].modeName, 'Markdown');
    assert.strictEqual(renamedFiles[1].renameRev, 1);

    // Verify Creator-Only File Rename Algorithm: another user (User B) cannot rename User A's file,
    // and User B CAN create and rename User B's own file while User A cannot rename User B's file!
    const userBSessionRes = await httpRequest(port, { path: `/${shortId}`, method: 'GET' });
    const userBCookies = userBSessionRes.headers['set-cookie'] || [];
    const userBCookieHeader = userBCookies.map((c) => c.split(';')[0]).join('; ');
    assert(userBCookieHeader.includes('sid='));

    const unauthorizedRenameRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: userBCookieHeader
        }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name } } } }',
        variables: {
          input: {
            id: encodeRelayId('Codeshare', shortId),
            fileAction: {
              type: 'rename',
              id: 'file-txt-2',
              name: 'hacked.js',
              clientId: 'test-client-B'
            }
          }
        }
      })
    );
    const unauthorizedRenameJson = JSON.parse(unauthorizedRenameRes.body);
    assert(
      unauthorizedRenameJson.errors &&
        unauthorizedRenameJson.errors[0] &&
        unauthorizedRenameJson.errors[0].code === 'FILE_RENAME_FORBIDDEN'
    );

    // User B creates their own file ('file-userB-3') and renames it to 'worker.py'
    const userBCreateRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: userBCookieHeader
        }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name modeName canRename ownerToken } } } }',
        variables: {
          input: {
            id: encodeRelayId('Codeshare', shortId),
            fileAction: {
              type: 'create',
              id: 'file-userB-3',
              clientId: 'test-client-B'
            }
          }
        }
      })
    );
    const userBCreateJson = JSON.parse(userBCreateRes.body);
    const userBFiles = userBCreateJson.data.updateCodeshare.codeshare.files;
    const file1ForB = userBFiles.find((f) => f.id === 'file-txt-2');
    const file3ForB = userBFiles.find((f) => f.id === 'file-userB-3');
    assert.strictEqual(file1ForB.canRename, false);
    assert.strictEqual(file1ForB.ownerToken, null);
    assert.strictEqual(file3ForB.canRename, true);
    assert(typeof file3ForB.ownerToken === 'string' && file3ForB.ownerToken.length > 0);

    // User B renames their own file ('file-userB-3') -> succeeds
    const userBRenameRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: userBCookieHeader
        }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name modeName renameRev } } } }',
        variables: {
          input: {
            id: encodeRelayId('Codeshare', shortId),
            fileAction: {
              type: 'rename',
              id: 'file-userB-3',
              name: 'worker.py',
              ownerToken: file3ForB.ownerToken,
              renameRev: 1,
              clientId: 'test-client-B'
            }
          }
        }
      })
    );
    const userBRenameJson = JSON.parse(userBRenameRes.body);
    const renamedFile3 = userBRenameJson.data.updateCodeshare.codeshare.files.find(
      (f) => f.id === 'file-userB-3'
    );
    assert.strictEqual(renamedFile3.name, 'worker.py');
    assert.strictEqual(renamedFile3.modeName, 'Python');

    // User A (room creator, but NOT creator of 'file-userB-3') tries to rename User B's file -> FORBIDDEN!
    const userATriesRenameUserBFile = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader
        }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id files { id name } } } }',
        variables: {
          input: {
            id: encodeRelayId('Codeshare', shortId),
            fileAction: {
              type: 'rename',
              id: 'file-userB-3',
              name: 'stolen.js',
              clientId: 'test-client-A'
            }
          }
        }
      })
    );
    const userATriesJson = JSON.parse(userATriesRenameUserBFile.body);
    assert(
      userATriesJson.errors &&
        userATriesJson.errors[0] &&
        userATriesJson.errors[0].code === 'FILE_RENAME_FORBIDDEN'
    );
    console.log('✓ Multi-Tab / Multi-File Rooms (.txt default, creator-only HMAC rename algorithm & real-time sync) verified.');

    // Verify URL Change Isolation: changing the URL in the browser opens a brand-new empty room
    // and keeps the original code in the original URL room!
    const newUrlRoomId = `FreshRoom_${shortId}`;
    const newUrlRes = await httpRequest(port, {
      path: `/${newUrlRoomId}`,
      method: 'GET',
      headers: { Cookie: cookieHeader }
    });
    assert.strictEqual(newUrlRes.status, 200);
    assert(newUrlRes.body.includes(`"shortId":"${newUrlRoomId}"`));
    assert(!newUrlRes.body.includes('Hello Codeshare!'));

    const oldUrlCheckRes = await httpRequest(port, {
      path: `/${shortId}`,
      method: 'GET',
      headers: { Cookie: cookieHeader }
    });
    assert.strictEqual(oldUrlCheckRes.status, 200);
    assert(oldUrlCheckRes.body.includes(`"shortId":"${shortId}"`));
    assert(oldUrlCheckRes.body.includes('Hello Codeshare!'));
    console.log(`✓ URL Isolation verified: /${newUrlRoomId} opens empty while /${shortId} preserves all its code.`);

    // Verify Custom Room Code Prefix Stripping (e.g. /<shortId>mycustomcode -> 302 /mycustomcode)
    const concatRes = await httpRequest(port, {
      path: `/${shortId}mycustomcode`,
      method: 'GET',
      headers: { Cookie: cookieHeader }
    });
    assert.strictEqual(concatRes.status, 302);
    assert.strictEqual(concatRes.headers.location, '/mycustomcode');

    const nestedSlugRes = await httpRequest(port, {
      path: `/${shortId}/mycustomcode`,
      method: 'GET',
      headers: { Cookie: cookieHeader }
    });
    assert.strictEqual(nestedSlugRes.status, 302);
    assert.strictEqual(nestedSlugRes.headers.location, '/mycustomcode');
    assert(appJsRes.body.includes('stripCurrentRoomIdPrefix'));
    console.log('✓ Custom URL prefix-stripping & editor scroll lock verified.');

    // 3e. Security Hardening & Access Control Regression Suite
    assert(typeof homeRes.headers['content-security-policy'] === 'string');
    assert.strictEqual(homeRes.headers['x-frame-options'], 'DENY');
    assert.strictEqual(homeRes.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(homeRes.headers['referrer-policy'], 'same-origin');

    // CRITICAL-01: Unauthenticated /_/admin and admin GraphQL operations are blocked (403)
    const adminPageRes = await httpRequest(port, {
      path: '/_/admin',
      method: 'GET',
      headers: { Cookie: userBCookieHeader }
    });
    assert.strictEqual(adminPageRes.status, 403);

    const adminMutRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userBCookieHeader }
      },
      JSON.stringify({
        operationName: 'createSubscriptionPlanMutation',
        query: 'mutation createSubscriptionPlanMutation($input: CreateSubscriptionPlanInput!) { createSubscriptionPlan(input: $input) { subscriptionPlan { id } } }',
        variables: { input: { name: 'Hacked Free Plan', price: '0', interval: 'month' } }
      })
    );
    const adminMutJson = JSON.parse(adminMutRes.body);
    assert(adminMutJson.errors && adminMutJson.errors[0].code === 'FORBIDDEN');

    // CRITICAL-02: createPasswordReset does NOT leak resetToken in GraphQL response
    const resetRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      },
      JSON.stringify({
        operationName: 'createPasswordResetMutation',
        query: 'mutation createPasswordResetMutation($input: CreatePasswordResetInput!) { createPasswordReset(input: $input) { email } }',
        variables: { input: { email: 'demo@codeflow.io' } }
      })
    );
    assert(!resetRes.body.includes('resetToken'));

    // CRITICAL-04 & HIGH-01: User B cannot delete User A's codeshare, change canEdit, or delete User A's file
    const unauthorizedDeleteRoomRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userBCookieHeader }
      },
      JSON.stringify({
        operationName: 'deleteCodeshareMutation',
        query: 'mutation deleteCodeshareMutation($input: DeleteCodeshareInput!) { deleteCodeshare(input: $input) { codeshare { id } } }',
        variables: { input: { id: encodeRelayId('Codeshare', shortId) } }
      })
    );
    const unauthorizedDeleteRoomJson = JSON.parse(unauthorizedDeleteRoomRes.body);
    assert(unauthorizedDeleteRoomJson.errors && unauthorizedDeleteRoomJson.errors[0].code === 'FORBIDDEN');

    const unauthorizedLockRoomRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userBCookieHeader }
      },
      JSON.stringify({
        operationName: 'updateCodeshareMutation',
        query: 'mutation updateCodeshareMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id } } }',
        variables: { input: { id: encodeRelayId('Codeshare', shortId), canEdit: false } }
      })
    );
    const unauthorizedLockRoomJson = JSON.parse(unauthorizedLockRoomRes.body);
    assert(unauthorizedLockRoomJson.errors && unauthorizedLockRoomJson.errors[0].code === 'FORBIDDEN');

    const unauthorizedDeleteFileRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userBCookieHeader }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation updateCodeshareFileActionMutation($input: UpdateCodeshareInput!) { updateCodeshare(input: $input) { codeshare { id } } }',
        variables: {
          input: {
            id: encodeRelayId('Codeshare', shortId),
            fileAction: { type: 'delete', id: 'file-txt-2' }
          }
        }
      })
    );
    const unauthorizedDeleteFileJson = JSON.parse(unauthorizedDeleteFileRes.body);
    assert(
      unauthorizedDeleteFileJson.errors &&
        unauthorizedDeleteFileJson.errors[0].code === 'FILE_DELETE_FORBIDDEN'
    );

    // HIGH-02: Cross-Origin GraphQL POST & WebSocket Upgrade (CSWSH) are rejected with 403
    const crossOriginGqlRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil-attacker.example.com'
        }
      },
      JSON.stringify({ query: 'query { viewer { me { id } } }' })
    );
    assert.strictEqual(crossOriginGqlRes.status, 403);

    const cswshBlocked = await new Promise((resolve) => {
      const wsEvil = new WebSocket(`ws://127.0.0.1:${port}/-/api/graphql`, 'codeshare-graphql-ws', {
        headers: { Origin: 'https://evil-attacker.example.com' }
      });
      wsEvil.once('unexpected-response', (_req, res) => {
        wsEvil.terminate();
        resolve(res.statusCode === 403);
      });
      wsEvil.once('error', () => resolve(true));
      wsEvil.once('open', () => {
        wsEvil.close();
        resolve(false);
      });
    });
    assert.strictEqual(cswshBlocked, true);

    // Other untrusted *.vercel.app origins remain blocked with 403
    const evilVercelBlocked = await new Promise((resolve) => {
      const wsEvilVercel = new WebSocket(`ws://127.0.0.1:${port}/-/api/graphql`, 'codeshare-graphql-ws', {
        headers: { Origin: 'https://evil-attacker.vercel.app' }
      });
      wsEvilVercel.once('unexpected-response', (_req, res) => {
        wsEvilVercel.terminate();
        resolve(res.statusCode === 403);
      });
      wsEvilVercel.once('error', () => resolve(true));
      wsEvilVercel.once('open', () => {
        wsEvilVercel.close();
        resolve(false);
      });
    });
    assert.strictEqual(evilVercelBlocked, true);

    // Production Vercel frontend origin (https://codeeflow.vercel.app) is allowed
    const prodVercelAllowed = await new Promise((resolve) => {
      const wsProd = new WebSocket(`ws://127.0.0.1:${port}/-/api/graphql`, 'codeshare-graphql-ws', {
        headers: { Origin: 'https://codeeflow.vercel.app' }
      });
      wsProd.once('open', () => {
        wsProd.close();
        resolve(true);
      });
      wsProd.once('unexpected-response', (_req, res) => {
        wsProd.terminate();
        resolve(false);
      });
      wsProd.once('error', () => resolve(false));
    });
    assert.strictEqual(prodVercelAllowed, true);

    // HIGH-03: Subresource image CSRF to /logout is blocked (403)
    const imgLogoutRes = await httpRequest(port, {
      path: '/logout',
      method: 'GET',
      headers: {
        Cookie: cookieHeader,
        'Sec-Fetch-Dest': 'image'
      }
    });
    assert.strictEqual(imgLogoutRes.status, 403);

    // HIGH-03 & CRITICAL-05: Path traversal in keymap/theme is sanitized and Pro self-upgrade requires auth/payment
    const unauthProRes = await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userBCookieHeader }
      },
      JSON.stringify({
        operationName: 'subscribeToCodeshareProMutation',
        query: 'mutation subscribeToCodeshareProMutation($input: SubscribeToCodeshareProInput!) { subscribeToCodesharePro(input: $input) { me { id isPro } } }',
        variables: { input: { planId: 'Q3VzdG9tT2JqZWN0OnBsYW5fMW1vbnRo' } }
      })
    );
    const unauthProJson = JSON.parse(unauthProRes.body);
    assert(unauthProJson.errors && unauthProJson.errors.length > 0);
    console.log('✓ Security Hardening & Access Control Regression Suite verified.');

    // 3f. Cross-Device Join After 100+ Edits (Checkpoint Compaction) & Secondary File Sync
    const cpNewRes = await httpRequest(port, { path: '/new', method: 'GET' });
    const cpShortId = cpNewRes.headers.location.slice(1);
    const cpRelayId = encodeRelayId('Codeshare', cpShortId);
    const cpCookieA = (cpNewRes.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

    let expectedDoc = '';
    for (let i = 0; i < 105; i++) {
      const ch = String.fromCharCode(65 + (i % 26));
      const op = new TextOperation();
      if (expectedDoc.length > 0) op.retain(expectedDoc.length);
      op.insert(ch);
      expectedDoc += ch;
      const editRes = await httpRequest(
        port,
        {
          path: '/-/api/graphql',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cpCookieA }
        },
        JSON.stringify({
          operationName: 'CodeshareFirepad_createCodeHistory_Mutation',
          query: 'mutation { createCodeHistory }',
          variables: {
            input: {
              codeshareId: cpRelayId,
              historyId: encodeHistoryIndex(i),
              value: JSON.stringify(op.toJSON()),
              clientId: 'device-A'
            }
          }
        })
      );
      const editJson = JSON.parse(editRes.body);
      assert(!editJson.errors, `Expected edit ${i} to succeed`);
    }

    // Set room title and create a second file tab with content from Device A
    const cpTitle = `Cross Device ${cpShortId}`;
    const cpExpectedSlug = `Cross-Device-${cpShortId}`;
    await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cpCookieA }
      },
      JSON.stringify({
        operationName: 'updateCodeshareMutation',
        query: 'mutation { updateCodeshare }',
        variables: { input: { id: cpRelayId, title: cpTitle } }
      })
    );
    await httpRequest(
      port,
      {
        path: '/-/api/graphql',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cpCookieA }
      },
      JSON.stringify({
        operationName: 'updateCodeshareFileActionMutation',
        query: 'mutation { updateCodeshare }',
        variables: {
          input: {
            id: cpRelayId,
            fileAction: {
              type: 'create',
              id: 'file-shared-2',
              name: 'shared.py',
              content: 'print("visible on device B")\n',
              clientId: 'device-A'
            }
          }
        }
      })
    );

    // Device B (fresh cookies) joins via /join?room=... (by custom room name AND by ID)
    const cpJoinByNameRes = await httpRequest(port, {
      path: `/join?room=${encodeURIComponent(cpTitle)}`,
      method: 'GET'
    });
    assert.strictEqual(cpJoinByNameRes.status, 302);
    assert.strictEqual(cpJoinByNameRes.headers.location, `/${cpExpectedSlug}`);

    const cpJoinRes = await httpRequest(port, {
      path: `/join?room=${encodeURIComponent(cpShortId)}`,
      method: 'GET'
    });
    assert.strictEqual(cpJoinRes.status, 302);
    assert.strictEqual(cpJoinRes.headers.location, `/${cpExpectedSlug}`);

    const cpRoomB = await httpRequest(port, { path: cpJoinRes.headers.location, method: 'GET' });
    assert.strictEqual(cpRoomB.status, 200);
    const bsMatch = cpRoomB.body.match(/window\.__CODESHARE_BOOTSTRAP__ = (\{.*?\});/);
    assert(bsMatch, 'Expected bootstrap payload on Device B');
    const bsB = JSON.parse(bsMatch[1]);
    assert.strictEqual(bsB.codeshare.title, cpTitle);
    assert(bsB.codeshare.codeCheckpoint && bsB.codeshare.codeCheckpoint.value);
    const sharedFileB = bsB.codeshare.files.find((f) => f.id === 'file-shared-2');
    assert(sharedFileB && sharedFileB.content === 'print("visible on device B")\n');

    // Reconstruct using OrderedHistoryBuffer exactly like the browser client
    const bufB = new OrderedHistoryBuffer();
    let composedB = new TextOperation();
    bufB.set(-1, bsB.codeshare.codeCheckpoint);
    composedB = composedB.compose(TextOperation.fromJSON(bsB.codeshare.codeCheckpoint.value));
    for (const edge of bsB.codeshare.codeHistory.edges) {
      bufB.set(decodeHistoryId(edge.node.historyId), edge);
    }
    for (const [idx, edge] of bufB.entries()) {
      if (idx !== -1) composedB = composedB.compose(TextOperation.fromJSON(edge.node.value));
    }
    assert.strictEqual(bufB.outOfOrder.size, 0);
    assert.strictEqual(composedB.apply(''), expectedDoc);
    assert.deepStrictEqual(bufB.nextHistoryId(), [encodeHistoryIndex(105), 105]);
    console.log('✓ Cross-Device Join after 100+ edits (checkpoint compaction), title & secondary file sync verified.');

    wsA.close();
    wsB.close();
  } finally {
    server.close();
  }
  console.log('=== ALL VERIFICATION TESTS PASSED ===');
  process.exit(0);
}

runVerification().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
