(() => {
  const aura = document.getElementById('agent-aura');
  const banner = document.getElementById('agent-banner');
  const bannerText = document.getElementById('agent-banner-text');
  const dragSvg = document.getElementById('agent-drag-svg');
  const rippleLayer = document.getElementById('agent-ripple-layer');
  const pointer = document.getElementById('agent-pointer');
  const pointerPill = document.getElementById('agent-pointer-pill');

  let curX = Math.round(window.innerWidth / 2);
  let curY = Math.round(window.innerHeight / 2);
  let hasShown = false;
  let animRaf = null;
  let clickTimer = null;

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  function applyPointerPos(x, y) {
    curX = x;
    curY = y;
    pointer.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    pointer.classList.toggle('flip-left', x > window.innerWidth - 220);
    pointer.classList.toggle('flip-up', y > window.innerHeight - 90);
  }

  function setDryRunStyle(dryRun) {
    const flag = Boolean(dryRun);
    aura.classList.toggle('is-dry-run', flag);
    banner.classList.toggle('is-dry-run', flag);
    pointer.classList.toggle('is-dry-run', flag);
  }

  function animateTo(targetX, targetY, durationMs = 220, onStep = null) {
    if (animRaf) {
      cancelAnimationFrame(animRaf);
      animRaf = null;
    }
    const startX = curX;
    const startY = curY;
    const startTs = performance.now();

    const tick = (now) => {
      const t = Math.min(1, (now - startTs) / Math.max(1, durationMs));
      const eased = easeOutCubic(t);
      const nx = startX + (targetX - startX) * eased;
      const ny = startY + (targetY - startY) * eased;
      applyPointerPos(nx, ny);
      if (onStep) onStep(nx, ny);
      if (t < 1) {
        animRaf = requestAnimationFrame(tick);
      } else {
        animRaf = null;
      }
    };
    animRaf = requestAnimationFrame(tick);
  }

  function spawnRipple(x, y, variant = 'click', dryRun = false) {
    const ring = document.createElement('div');
    ring.className = 'agent-ripple';
    if (variant === 'right') ring.classList.add('is-right');
    if (variant === 'scroll') ring.classList.add('is-scroll');
    if (dryRun) ring.classList.add('is-dry-run');
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    rippleLayer.appendChild(ring);
    window.setTimeout(() => ring.remove(), 600);
  }

  function handleCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;

    switch (cmd.type) {
      case 'show': {
        setDryRunStyle(cmd.dryRun);
        aura.classList.add('is-visible');
        banner.classList.add('is-visible');
        bannerText.textContent = cmd.dryRun
          ? 'ScreenLens+ Agent (Dry-Run) · Esc to stop'
          : 'ScreenLens+ Agent · Esc to stop';
        if (!hasShown) {
          hasShown = true;
          applyPointerPos(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
        }
        pointer.classList.add('is-visible');
        pointerPill.textContent = cmd.dryRun ? 'Dry-run' : 'Ready';
        break;
      }

      case 'status': {
        if (typeof cmd.text === 'string' && cmd.text.trim()) {
          bannerText.textContent = `${cmd.text.trim()} · Esc to stop`;
        }
        break;
      }

      case 'move': {
        const x = Number(cmd.x);
        const y = Number(cmd.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) break;
        setDryRunStyle(cmd.dryRun);
        if (!hasShown) {
          hasShown = true;
          applyPointerPos(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
        }
        aura.classList.add('is-visible');
        banner.classList.add('is-visible');
        pointer.classList.add('is-visible');
        if (typeof cmd.label === 'string' && cmd.label.trim()) {
          pointerPill.textContent = cmd.label.trim();
        }
        animateTo(x, y, Number(cmd.durationMs) || 220);
        break;
      }

      case 'pulse': {
        const x = Number.isFinite(Number(cmd.x)) ? Number(cmd.x) : curX;
        const y = Number.isFinite(Number(cmd.y)) ? Number(cmd.y) : curY;
        const action = String(cmd.action || 'click');
        const dryRun = Boolean(cmd.dryRun);
        setDryRunStyle(dryRun);
        pointer.classList.add('is-clicking');
        if (clickTimer) clearTimeout(clickTimer);
        clickTimer = window.setTimeout(() => pointer.classList.remove('is-clicking'), 140);

        if (action === 'right_click') {
          spawnRipple(x, y, 'right', dryRun);
        } else if (action === 'scroll') {
          spawnRipple(x, y, 'scroll', dryRun);
        } else if (action === 'double_click' || action === 'triple_click') {
          spawnRipple(x, y, 'click', dryRun);
          window.setTimeout(() => spawnRipple(x, y, 'click', dryRun), 130);
          if (action === 'triple_click') {
            window.setTimeout(() => spawnRipple(x, y, 'click', dryRun), 260);
          }
        } else {
          spawnRipple(x, y, 'click', dryRun);
        }
        break;
      }

      case 'drag': {
        const sx = Number(cmd.startX);
        const sy = Number(cmd.startY);
        const ex = Number(cmd.endX);
        const ey = Number(cmd.endY);
        if (![sx, sy, ex, ey].every(Number.isFinite)) break;
        const dryRun = Boolean(cmd.dryRun);
        setDryRunStyle(dryRun);
        aura.classList.add('is-visible');
        banner.classList.add('is-visible');
        pointer.classList.add('is-visible');
        if (typeof cmd.label === 'string' && cmd.label.trim()) {
          pointerPill.textContent = cmd.label.trim();
        }

        applyPointerPos(sx, sy);
        const ns = 'http://www.w3.org/2000/svg';
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', String(sx));
        line.setAttribute('y1', String(sy));
        line.setAttribute('x2', String(sx));
        line.setAttribute('y2', String(sy));
        line.setAttribute('class', dryRun ? 'agent-drag-line is-dry-run' : 'agent-drag-line');
        dragSvg.appendChild(line);

        spawnRipple(sx, sy, 'click', dryRun);
        animateTo(ex, ey, Number(cmd.durationMs) || 340, (nx, ny) => {
          line.setAttribute('x2', String(nx));
          line.setAttribute('y2', String(ny));
        });
        window.setTimeout(() => {
          spawnRipple(ex, ey, 'click', dryRun);
          line.classList.add('is-fading');
          window.setTimeout(() => line.remove(), 460);
        }, Number(cmd.durationMs) || 340);
        break;
      }

      case 'hide': {
        if (animRaf) {
          cancelAnimationFrame(animRaf);
          animRaf = null;
        }
        hasShown = false;
        aura.classList.remove('is-visible');
        banner.classList.remove('is-visible');
        pointer.classList.remove('is-visible', 'is-clicking');
        dragSvg.replaceChildren();
        rippleLayer.replaceChildren();
        break;
      }

      default:
        break;
    }
  }

  window.agentCursor?.onCommand(handleCommand);
})();
