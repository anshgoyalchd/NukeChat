const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const req = createRequire(path.resolve(__dirname, '../../package.json'));
const puppeteer = req('puppeteer-core');

const os = require('os');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const publicDir = path.resolve(__dirname, '../public');

async function generateOgImage() {
  console.log('[generate-og-image] Launching browser...');
  const tempProfileDir = path.join(os.tmpdir(), 'puppeteer_og_' + Date.now());
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    userDataDir: tempProfileDir,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 2 });

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="UTF-8">
          <link rel="preconnect" href="https://fonts.googleapis.com">
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
          <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800;900&display=swap" rel="stylesheet">
          <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
              width: 1200px;
              height: 630px;
              background: #0B0B0C;
              font-family: 'Inter', sans-serif;
              color: #FFFFFF;
              display: flex;
              flex-direction: column;
              justify-content: space-between;
              padding: 64px 72px;
              position: relative;
              overflow: hidden;
            }
            .bg-glow-1 {
              position: absolute;
              top: -120px;
              right: -100px;
              width: 600px;
              height: 600px;
              background: radial-gradient(circle, rgba(99, 102, 241, 0.22) 0%, rgba(99, 102, 241, 0) 70%);
              border-radius: 50%;
              filter: blur(40px);
            }
            .bg-glow-2 {
              position: absolute;
              bottom: -150px;
              left: -80px;
              width: 550px;
              height: 550px;
              background: radial-gradient(circle, rgba(244, 63, 94, 0.18) 0%, rgba(244, 63, 94, 0) 70%);
              border-radius: 50%;
              filter: blur(40px);
            }
            .top-bar {
              display: flex;
              align-items: center;
              justify-content: space-between;
              position: relative;
              z-index: 10;
            }
            .logo-wrap {
              display: flex;
              align-items: center;
              gap: 16px;
            }
            .icon-badge {
              width: 64px;
              height: 64px;
              background: #FFFFFF;
              border-radius: 18px;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 36px;
              box-shadow: 0 8px 24px rgba(0,0,0,0.5);
              border: 2px solid rgba(244, 63, 94, 0.6);
            }
            .brand-name {
              font-size: 32px;
              font-weight: 900;
              letter-spacing: -0.5px;
              text-transform: uppercase;
              background: linear-gradient(135deg, #FFFFFF 0%, #E2E8F0 100%);
              -webkit-background-clip: text;
              -webkit-text-fill-color: transparent;
            }
            .pill {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              background: rgba(244, 63, 94, 0.12);
              border: 1px solid rgba(244, 63, 94, 0.35);
              color: #FB7185;
              padding: 8px 18px;
              border-radius: 999px;
              font-size: 13px;
              font-weight: 800;
              letter-spacing: 0.5px;
              text-transform: uppercase;
            }
            .content {
              position: relative;
              z-index: 10;
              max-width: 980px;
            }
            .headline {
              font-size: 60px;
              font-weight: 900;
              line-height: 1.1;
              letter-spacing: -1.5px;
              margin-bottom: 20px;
            }
            .headline span {
              background: linear-gradient(135deg, #F43F5E 0%, #FB7185 50%, #FDA4AF 100%);
              -webkit-background-clip: text;
              -webkit-text-fill-color: transparent;
            }
            .subhead {
              font-size: 24px;
              font-weight: 500;
              color: #94A3B8;
              line-height: 1.4;
              margin-bottom: 32px;
              max-width: 900px;
            }
            .features {
              display: flex;
              flex-wrap: wrap;
              gap: 12px;
            }
            .feature-tag {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              background: rgba(255, 255, 255, 0.05);
              border: 1px solid rgba(255, 255, 255, 0.12);
              padding: 10px 18px;
              border-radius: 12px;
              font-size: 14px;
              font-weight: 600;
              color: #E2E8F0;
              backdrop-filter: blur(8px);
            }
            .bottom-bar {
              display: flex;
              align-items: center;
              justify-content: space-between;
              border-top: 1px solid rgba(255, 255, 255, 0.1);
              padding-top: 24px;
              position: relative;
              z-index: 10;
            }
            .url {
              font-size: 16px;
              font-weight: 700;
              color: #818CF8;
              letter-spacing: 0.5px;
            }
            .zero-logs {
              font-size: 14px;
              font-weight: 600;
              color: #64748B;
            }
          </style>
        </head>
        <body>
          <div class="bg-glow-1"></div>
          <div class="bg-glow-2"></div>
          
          <div class="top-bar">
            <div class="logo-wrap">
              <div class="icon-badge">💣</div>
              <div class="brand-name">Nuke Chat</div>
            </div>
            <div class="pill">⚡ Ephemeral &amp; Zero-Knowledge</div>
          </div>

          <div class="content">
            <h1 class="headline">Talk. Share. <span>Nuke It.</span></h1>
            <p class="subhead">Free, anonymous, disposable web chat rooms. Create end-to-end encrypted rooms or direct P2P mesh transfers. Zero sign-up, zero server logs.</p>
            <div class="features">
              <div class="feature-tag">🔒 Client-Side AES-256-GCM</div>
              <div class="feature-tag">🌐 WebRTC P2P File Transfer</div>
              <div class="feature-tag">⚡ Local Wi-Fi Direct Meetings</div>
              <div class="feature-tag">💥 Democratic Nuke Button</div>
              <div class="feature-tag">🚫 No Accounts or Phone Required</div>
            </div>
          </div>

          <div class="bottom-bar">
            <div class="url">https://nuke-chat.pages.dev</div>
            <div class="zero-logs">100% Free · Open Source · Cloudflare Edge</div>
          </div>
        </body>
      </html>
    `;

    await page.setContent(html, { waitUntil: 'networkidle0' });
    const outPath = path.join(publicDir, 'og-image.png');
    await page.screenshot({ path: outPath, type: 'png' });
    console.log('[generate-og-image] Successfully created:', outPath);
  } finally {
    await browser.close();
  }
}

generateOgImage().catch(err => {
  console.error('[generate-og-image] Failed:', err);
  process.exit(1);
});
