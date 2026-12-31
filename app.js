/* web/app.js - 双人定制版你画我猜（EMQX WSS 免费实时联机 + Canvas 2D） */
(function () {
  'use strict';

  const ROUND_DURATION = 90;
  const BASE_CANVAS_WIDTH = 350;
  const TOPIC_NAMESPACE = 'couple-draw-guess-2026-jack/v1/room';
  const ROOM_EXPIRE_MS = 6 * 60 * 60 * 1000; // 6小时后允许复用同房间号

  const BROKER_URLS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081'
  ];

  const COLORS = [
    { name: '炭黑', value: '#2D3436' },
    { name: '樱桃红', value: '#FF5252' },
    { name: '阳光黄', value: '#FFB300' },
    { name: '森林绿', value: '#2ECC71' },
    { name: '天空蓝', value: '#3498DB' }
  ];

  const BRUSH_SIZES = [
    { label: '细', value: 3, dot: 5 },
    { label: '中', value: 6, dot: 8 },
    { label: '粗', value: 12, dot: 12 }
  ];

  // ---------- 工具函数 ----------
  const $ = (id) => document.getElementById(id);
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const normalizeAnswer = (s) =>
    String(s || '')
      .trim()
      .replace(/\s+/g, '')
      .toLowerCase();

  function generateRoomId() {
    return String(Math.floor(1000 + Math.random() * 9000));
  }

  function getOrCreatePlayerId() {
    let pid = localStorage.getItem('couple_draw_web_uid');
    if (!pid) {
      pid = `u_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem('couple_draw_web_uid', pid);
    }
    return pid;
  }

  let toastTimer = null;
  function showToast(msg, duration = 2200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  async function copyText(text, okMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(okMsg || '已复制');
        return;
      }
    } catch (_) {
      // 回退到 execCommand
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(okMsg || '已复制');
    } catch (_) {
      showToast('请手动复制：' + text, 3500);
    } finally {
      document.body.removeChild(ta);
    }
  }

  // ---------- 全局应用状态 ----------
  const state = {
    playerId: getOrCreatePlayerId(),
    nickname: localStorage.getItem('couple_draw_web_nick') || '',
    isLocalMode: false,
    roomId: '',
    myRole: 'host', // 'host' | 'guest'

    // 房间同步数据（按写入权限拆分，零冲突）
    meta: null,
    strokes: [],
    messages: [],
    messageIdSet: new Set(),

    // 绘图状态
    currentColor: COLORS[0].value,
    currentWidth: BRUSH_SIZES[1].value,
    isEraser: false,
    isDrawing: false,
    activePointerId: null,
    currentStroke: null,
    drawingRound: 1,
    lastPoint: null,
    lastMidPoint: null,
    lastLivePushAt: 0,

    // 画布实例
    canvas: null,
    ctx: null,
    dpr: 1,
    canvasW: 0,
    canvasH: 0,
    renderedStrokes: [],
    remoteLiveStroke: null,
    holdCanvasForModal: false,
    pendingRoundStrokes: null,

    // 倒计时与结算
    countdownTimer: null,
    roundEndTime: 0,
    lastRoundKey: '',
    lastHandledResultId: '',
    handlingTimeout: false,

    // MQTT 连接
    client: null,
    brokerIndex: 0,
    connected: false,
    pendingMetaResolve: null,
    lastSavedDataUrl: ''
  };

  function getTopics(roomId) {
    const base = `${TOPIC_NAMESPACE}/${roomId}`;
    return {
      all: `${base}/#`,
      meta: `${base}/meta`,
      strokes: `${base}/strokes`,
      live: `${base}/live`,
      chat: `${base}/chat`,
      chatLog: `${base}/chat_log`
    };
  }

  // ---------- MQTT 连接管理 ----------
  function setLobbyNet(status, text) {
    const dot = $('lobbyNetDot');
    dot.className = 'net-dot' + (status ? ` ${status}` : '');
    $('lobbyNetText').textContent = text;
  }

  function setConnStrip(text) {
    const el = $('connStrip');
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = text;
      el.classList.remove('hidden');
    }
  }

  function connectMQTT() {
    return new Promise((resolve, reject) => {
      if (state.client && state.connected) {
        resolve(state.client);
        return;
      }

      if (typeof window.mqtt === 'undefined') {
        reject(new Error('实时组件加载失败，请刷新页面'));
        return;
      }

      if (state.client) {
        try {
          state.client.end(true);
        } catch (_) {}
        state.client = null;
      }

      const url = BROKER_URLS[state.brokerIndex % BROKER_URLS.length];
      setLobbyNet('busy', '正在连接实时通道...');

      const clientId = `cdg_${state.playerId}_${Math.random().toString(36).slice(2, 6)}`;
      const client = window.mqtt.connect(url, {
        clientId,
        clean: true,
        connectTimeout: 6000,
        reconnectPeriod: 2500,
        keepalive: 30
      });

      let settled = false;
      const failTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            client.end(true);
          } catch (_) {}
          if (state.brokerIndex + 1 < BROKER_URLS.length) {
            state.brokerIndex += 1;
            connectMQTT().then(resolve).catch(reject);
          } else {
            setLobbyNet('', '连接超时');
            reject(new Error('实时通道连接超时，请检查网络后重试'));
          }
        }
      }, 6500);

      client.on('connect', () => {
        state.connected = true;
        state.client = client;
        setLobbyNet('online', '异地实时通道已连接');
        setConnStrip('');

        // 若断线重连时已在房间内，重新订阅房间主题
        if (!state.isLocalMode && state.roomId) {
          const topics = getTopics(state.roomId);
          client.subscribe(topics.all, { qos: 1 });
        }

        if (!settled) {
          settled = true;
          clearTimeout(failTimer);
          resolve(client);
        }
      });

      client.on('reconnect', () => {
        state.connected = false;
        if (!state.isLocalMode && state.roomId) {
          setConnStrip('网络波动，正在自动重连实时画板...');
        }
      });

      client.on('offline', () => {
        state.connected = false;
        if (!state.isLocalMode && state.roomId) {
          setConnStrip('实时连接暂时断开，等待网络恢复...');
        }
      });

      client.on('error', (err) => {
        console.warn('MQTT error:', err);
      });

      client.on('message', (topic, payloadBuf) => {
        handleMqttMessage(topic, payloadBuf);
      });
    });
  }

  function publishJson(topic, data, opts = {}) {
    if (!state.client || !state.connected) return;
    state.client.publish(topic, JSON.stringify(data), {
      qos: opts.qos != null ? opts.qos : 1,
      retain: !!opts.retain
    });
  }

  function handleMqttMessage(topic, payloadBuf) {
    if (state.isLocalMode || !state.roomId) return;
    const topics = getTopics(state.roomId);
    let data = null;
    try {
      const str = payloadBuf.toString();
      if (!str) return;
      data = JSON.parse(str);
    } catch (_) {
      return;
    }

    // 房间探测期（创建/加入时等待保留的 meta）
    if (topic === topics.meta && state.pendingMetaResolve) {
      const resolver = state.pendingMetaResolve;
      state.pendingMetaResolve = null;
      resolver(data);
      return;
    }

    if (topic === topics.meta) {
      applyMetaUpdate(data);
    } else if (topic === topics.strokes) {
      handleCloudStrokes(data);
    } else if (topic === topics.live) {
      handleRemoteLiveStroke(data);
    } else if (topic === topics.chatLog) {
      if (Array.isArray(data)) {
        mergeMessages(data);
      }
    } else if (topic === topics.chat) {
      if (Array.isArray(data)) {
        mergeMessages(data);
      } else if (data && data.id) {
        mergeMessages([data]);
      }
    }
  }

  /**
   * 查询某个房间号当前是否有保留在云端的有效 meta
   */
  function probeRoomMeta(roomId, timeoutMs = 1300) {
    return new Promise((resolve) => {
      const topics = getTopics(roomId);
      let done = false;
      const finish = (meta) => {
        if (done) return;
        done = true;
        state.pendingMetaResolve = null;
        resolve(meta);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);
      state.pendingMetaResolve = (meta) => {
        clearTimeout(timer);
        finish(meta);
      };

      state.client.subscribe(topics.meta, { qos: 1 }, (err) => {
        if (err) {
          clearTimeout(timer);
          finish(null);
        }
      });
    });
  }

  // ---------- 房间创建 / 加入 / 本地试画 ----------
  function createFreshMeta(roomId, hostName, isLocal) {
    const now = Date.now();
    const first = window.pickRandomWord([]);
    return {
      roomId,
      status: isLocal ? 'playing' : 'waiting',
      hostId: isLocal ? 'local_host' : state.playerId,
      hostName: hostName || '房主小画家',
      guestId: isLocal ? 'local_guest' : '',
      guestName: isLocal ? '模拟另一半' : '',
      drawer: 'host',
      round: 1,
      roundDuration: ROUND_DURATION,
      roundStartTime: isLocal ? now : 0,
      currentWord: first.word,
      category: first.category,
      usedWords: first.nextUsedWords,
      scores: { host: 0, guest: 0 },
      lastRoundResult: null,
      createdAt: now,
      updatedAt: now
    };
  }

  function resetRoomRuntime(roomId, role, isLocal) {
    state.isLocalMode = isLocal;
    state.roomId = roomId;
    state.myRole = role;
    state.meta = null;
    state.strokes = [];
    state.renderedStrokes = [];
    state.remoteLiveStroke = null;
    state.messages = [];
    state.messageIdSet = new Set();
    state.isDrawing = false;
    state.currentStroke = null;
    state.holdCanvasForModal = false;
    state.pendingRoundStrokes = null;
    state.lastRoundKey = '';
    state.lastHandledResultId = '';
    state.handlingTimeout = false;
    $('chatFeed').innerHTML = '';
    $('roundModal').classList.add('hidden');
  }

  async function onCreateRoom() {
    let roomId = ($('roomIdInput').value || '').replace(/\D/g, '').slice(0, 4);
    if (!roomId) {
      roomId = generateRoomId();
      $('roomIdInput').value = roomId;
    } else if (roomId.length < 4) {
      showToast('请输入 4 位数字房间号');
      return;
    }

    const hostName = ($('nicknameInput').value || '').trim() || '房主小画家';
    saveNickname();
    setLobbyButtonsDisabled(true);

    try {
      await connectMQTT();
      state.roomId = roomId;
      state.isLocalMode = false;

      const existing = await probeRoomMeta(roomId, 1100);
      if (
        existing &&
        existing.roomId === roomId &&
        Date.now() - (existing.updatedAt || existing.createdAt || 0) < ROOM_EXPIRE_MS
      ) {
        if (existing.hostId === state.playerId) {
          enterOnlineRoom(roomId, 'host', existing);
          showToast('已自动回到你刚才的房间');
          return;
        }
        if (existing.guestId && existing.guestId !== state.playerId) {
          showToast('该房间号正被使用，已为你换一个新房号');
          $('roomIdInput').value = generateRoomId();
          state.client.unsubscribe(getTopics(roomId).meta);
          return;
        }
      }

      const freshMeta = createFreshMeta(roomId, hostName, false);
      const initMsg = {
        id: `sys_create_${freshMeta.createdAt}`,
        sender: 'system',
        senderName: '系统',
        text: `房间 ${roomId} 已创建，发链接给 Ta 就能异地联机开画~`,
        isSystem: true,
        isCorrect: false,
        timestamp: freshMeta.createdAt
      };

      resetRoomRuntime(roomId, 'host', false);
      enterGameScreen();

      const topics = getTopics(roomId);
      state.client.subscribe(topics.all, { qos: 1 });
      publishJson(topics.meta, freshMeta, { retain: true, qos: 1 });
      publishJson(topics.strokes, { round: 1, strokes: [] }, { retain: true, qos: 1 });
      publishJson(topics.chatLog, [initMsg], { retain: true, qos: 1 });

      applyMetaUpdate(freshMeta);
      mergeMessages([initMsg]);
    } catch (err) {
      showToast(err.message || '连接失败，请重试', 3000);
    } finally {
      setLobbyButtonsDisabled(false);
    }
  }

  async function onJoinRoom() {
    const roomId = ($('roomIdInput').value || '').replace(/\D/g, '').slice(0, 4);
    if (roomId.length < 4) {
      showToast('请输入 4 位数字房间号');
      return;
    }

    const guestName = ($('nicknameInput').value || '').trim() || '甜蜜猜词官';
    saveNickname();
    setLobbyButtonsDisabled(true);

    try {
      await connectMQTT();
      state.roomId = roomId;
      state.isLocalMode = false;

      const existing = await probeRoomMeta(roomId, 2000);
      if (!existing || existing.roomId !== roomId) {
        state.client.unsubscribe(getTopics(roomId).meta);
        showToast('找不到该房间，请先让房主创建~');
        return;
      }

      // 断线重连
      if (existing.hostId === state.playerId) {
        enterOnlineRoom(roomId, 'host', existing);
        return;
      }
      if (existing.guestId === state.playerId) {
        enterOnlineRoom(roomId, 'guest', existing);
        return;
      }
      if (existing.guestId && existing.guestId !== state.playerId) {
        state.client.unsubscribe(getTopics(roomId).meta);
        showToast('这个房间已经满员啦，换个房号吧~');
        return;
      }

      const now = Date.now();
      const updatedMeta = Object.assign({}, existing, {
        guestId: state.playerId,
        guestName,
        status: 'playing',
        roundStartTime: now,
        updatedAt: now
      });

      const joinMsg = {
        id: `sys_join_${now}`,
        sender: 'system',
        senderName: '系统',
        text: `🎉 ${guestName} 加入房间啦！第 ${updatedMeta.round} 轮正式开始~`,
        isSystem: true,
        isCorrect: false,
        timestamp: now
      };

      enterOnlineRoom(roomId, 'guest', updatedMeta);
      const topics = getTopics(roomId);
      publishJson(topics.meta, updatedMeta, { retain: true, qos: 1 });
      sendChatMessages([joinMsg]);
    } catch (err) {
      showToast(err.message || '加入房间失败', 3000);
    } finally {
      setLobbyButtonsDisabled(false);
    }
  }

  function enterOnlineRoom(roomId, role, initialMeta) {
    resetRoomRuntime(roomId, role, false);
    enterGameScreen();
    const topics = getTopics(roomId);
    state.client.subscribe(topics.all, { qos: 1 });
    applyMetaUpdate(initialMeta);
  }

  function onStartLocalDemo() {
    saveNickname();
    const myName = ($('nicknameInput').value || '').trim() || '小画家';
    resetRoomRuntime('试画', 'host', true);
    enterGameScreen();

    const meta = createFreshMeta('试画', myName, true);
    const introMsg = {
      id: `sys_local_${meta.createdAt}`,
      sender: 'system',
      senderName: '系统',
      text: '🎨 本地试画模式：画完点左上角「🔀 切视角」即可模拟另一半猜词与答对弹窗~',
      isSystem: true,
      isCorrect: false,
      timestamp: meta.createdAt
    };

    applyMetaUpdate(meta);
    mergeMessages([introMsg]);
  }

  function leaveRoom() {
    stopCountdown();
    if (state.client && !state.isLocalMode && state.roomId) {
      try {
        state.client.unsubscribe(getTopics(state.roomId).all);
      } catch (_) {}
    }
    state.roomId = '';
    state.isLocalMode = false;
    $('gameView').classList.add('hidden');
    $('lobbyView').classList.remove('hidden');
    $('roundModal').classList.add('hidden');
    $('saveModal').classList.add('hidden');
    $('customWordModal').classList.add('hidden');
    setConnStrip('');
  }

  function setLobbyButtonsDisabled(disabled) {
    $('createRoomBtn').disabled = disabled;
    $('joinRoomBtn').disabled = disabled;
  }

  function saveNickname() {
    const val = ($('nicknameInput').value || '').trim().slice(0, 10);
    state.nickname = val;
    localStorage.setItem('couple_draw_web_nick', val);
  }

  function enterGameScreen() {
    $('lobbyView').classList.add('hidden');
    $('gameView').classList.remove('hidden');
    requestAnimationFrame(() => initCanvasSize(true));
  }

  // ---------- 视图状态渲染 ----------
  function isCurrentDrawer() {
    return state.meta && state.meta.drawer === state.myRole;
  }

  function applyMetaUpdate(meta) {
    if (!meta) return;
    const prevMeta = state.meta;
    // 忽略过期旧包
    if (
      prevMeta &&
      meta.round < prevMeta.round &&
      (meta.updatedAt || 0) < (prevMeta.updatedAt || 0)
    ) {
      return;
    }

    state.meta = meta;
    const drawerNow = isCurrentDrawer();

    // 结算事件弹窗
    const res = meta.lastRoundResult;
    if (res && res.id && res.id !== state.lastHandledResultId) {
      const isInitial = !prevMeta;
      state.lastHandledResultId = res.id;
      const isRecent = Date.now() - (res.timestamp || 0) < 15000;
      if (!isInitial || isRecent) {
        openRoundResultModal(res, meta);
      }
    }

    // 切回合时重置绘图锁和临时实时线
    if (!prevMeta || prevMeta.round !== meta.round || prevMeta.drawer !== meta.drawer) {
      state.handlingTimeout = false;
      state.isDrawing = false;
      state.currentStroke = null;
      state.remoteLiveStroke = null;
      if (state.holdCanvasForModal) {
        // 弹窗关闭后自动切换为新一轮空画布
        state.pendingRoundStrokes = [];
      } else {
        state.strokes = [];
        state.pendingRoundStrokes = null;
        redrawCanvasFull();
      }
    }

    renderHeaderAndPrompt(meta, drawerNow);
    syncCountdown(meta);
    updateToolbarDisabled();
  }

  function renderHeaderAndPrompt(meta, drawerNow) {
    $('roundPill').textContent = `第 ${meta.round || 1} 轮`;

    if (state.isLocalMode) {
      $('roomCopyPill').classList.add('hidden');
      $('localSwitchBtn').classList.remove('hidden');
    } else {
      $('roomCopyPill').classList.remove('hidden');
      $('localSwitchBtn').classList.add('hidden');
      $('roomCodeLabel').textContent = meta.roomId;
      $('waitingRoomCode').textContent = meta.roomId;
    }

    // 双方计分
    $('hostNameLabel').textContent = meta.hostName || '房主';
    $('guestNameLabel').textContent = meta.guestName || '等待Ta';
    $('hostScoreVal').textContent = (meta.scores && meta.scores.host) || 0;
    $('guestScoreVal').textContent = (meta.scores && meta.scores.guest) || 0;

    const hostDraws = meta.drawer === 'host';
    $('hostRoleIcon').textContent = hostDraws ? '🎨' : '💭';
    $('guestRoleIcon').textContent = hostDraws ? '💭' : '🎨';
    $('hostScoreChip').classList.toggle('active', hostDraws);
    $('guestScoreChip').classList.toggle('active', !hostDraws);

    // 题目提示条
    const bar = $('promptBar');
    bar.classList.toggle('drawer', drawerNow);
    bar.classList.toggle('guesser', !drawerNow);

    if (drawerNow) {
      $('roleTag').textContent = '画手';
      $('promptMain').textContent = meta.currentWord || '';
      $('promptCat').textContent = meta.category || '专属词库';
      $('changeWordBtn').classList.remove('hidden');
      $('customWordBtn').classList.remove('hidden');
      $('drawerToolbar').classList.remove('hidden');
      $('guessForm').classList.add('hidden');
      $('chatFeed').classList.remove('tall');
      $('chatFeed').classList.add('compact');
      $('canvasBadge').textContent = state.isEraser ? '橡皮擦模式' : '手指在画布上自由作画';
    } else {
      $('roleTag').textContent = '猜词';
      $('promptMain').textContent = `${(meta.currentWord || '').length} 个字`;
      $('promptCat').textContent = `分类：${meta.category || '专属词库'}`;
      $('changeWordBtn').classList.add('hidden');
      $('customWordBtn').classList.add('hidden');
      $('drawerToolbar').classList.add('hidden');
      $('guessForm').classList.remove('hidden');
      $('chatFeed').classList.remove('compact');
      $('chatFeed').classList.add('tall');
      const drawerName = meta.drawer === 'host' ? meta.hostName : meta.guestName;
      $('canvasBadge').textContent = `正在实时观看 ${drawerName || 'Ta'} 作画...`;
    }

    // 等待状态覆盖层
    const waiting = meta.status !== 'playing';
    $('waitingCover').classList.toggle('hidden', !waiting);
    $('guessInput').disabled = waiting;
    $('guessInput').placeholder = waiting ? '等待另一半加入...' : '猜猜 Ta 画的是什么...';
  }

  function updateToolbarDisabled() {
    const empty = state.strokes.length === 0;
    $('undoBtn').disabled = empty;
    $('clearBtn').disabled = empty;
  }

  // ---------- 实时消息合并与渲染 ----------
  function mergeMessages(list) {
    let added = false;
    for (const m of list) {
      if (!m || !m.id || state.messageIdSet.has(m.id)) continue;
      state.messageIdSet.add(m.id);
      state.messages.push(m);
      appendMessageDom(m);
      added = true;
    }
    if (added) {
      if (state.messages.length > 80) {
        state.messages = state.messages.slice(-80);
      }
      const feed = $('chatFeed');
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function appendMessageDom(m) {
    const feed = $('chatFeed');
    const row = document.createElement('div');
    if (m.isSystem) {
      row.className = 'msg-row center';
      const el = document.createElement('span');
      el.className = 'msg-sys';
      el.textContent = m.text;
      row.appendChild(el);
    } else {
      const isSelf = m.sender === state.myRole;
      row.className = `msg-row ${isSelf ? 'right' : 'left'}`;
      const bubble = document.createElement('div');
      bubble.className = `msg-bubble ${m.isCorrect ? 'correct' : isSelf ? 'self' : 'other'}`;
      const senderSpan = document.createElement('span');
      senderSpan.className = 'msg-sender';
      senderSpan.textContent = `${m.senderName}：`;
      const textNode = document.createTextNode(m.text);
      bubble.appendChild(senderSpan);
      bubble.appendChild(textNode);
      row.appendChild(bubble);
    }
    feed.appendChild(row);
  }

  function sendChatMessages(newMsgs) {
    mergeMessages(newMsgs);
    if (state.isLocalMode) return;
    const topics = getTopics(state.roomId);
    publishJson(topics.chat, newMsgs, { qos: 1, retain: false });
    // 同时刷新保留的最近 40 条记录，方便断线重连后看到聊天记录
    publishJson(topics.chatLog, state.messages.slice(-40), { qos: 1, retain: true });
  }

  // ---------- 90秒倒计时 ----------
  function syncCountdown(meta) {
    if (meta.status !== 'playing' || !meta.roundStartTime) {
      stopCountdown();
      updateTimerUI(meta.roundDuration || ROUND_DURATION, false);
      return;
    }

    const duration = meta.roundDuration || ROUND_DURATION;
    const key = `${meta.round}_${meta.roundStartTime}`;
    if (key !== state.lastRoundKey) {
      state.lastRoundKey = key;
      const now = Date.now();
      const elapsed = now - meta.roundStartTime;
      if (elapsed >= -4500 && elapsed <= 4500) {
        state.roundEndTime = now + duration * 1000;
      } else {
        state.roundEndTime = meta.roundStartTime + duration * 1000;
      }
    }

    stopCountdown();
    const tick = () => {
      const remain = clamp(Math.ceil((state.roundEndTime - Date.now()) / 1000), 0, duration);
      updateTimerUI(remain, true);
      if (remain <= 0) {
        stopCountdown();
        if (isCurrentDrawer() && state.meta && state.meta.status === 'playing' && !state.handlingTimeout) {
          handleRoundTimeout();
        }
      }
    };
    tick();
    state.countdownTimer = setInterval(tick, 500);
  }

  function stopCountdown() {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function updateTimerUI(remain, isPlaying) {
    const el = $('timerPill');
    el.textContent = `⏱ ${remain}s`;
    el.classList.toggle('urgent', isPlaying && remain <= 15);
  }

  function handleRoundTimeout() {
    const meta = state.meta;
    if (!meta) return;
    state.handlingTimeout = true;

    const now = Date.now();
    const nextDrawer = meta.drawer === 'host' ? 'guest' : 'host';
    const nextRound = (meta.round || 1) + 1;
    const nextPick = window.pickRandomWord(meta.usedWords, meta.currentWord);

    const nextMeta = Object.assign({}, meta, {
      round: nextRound,
      drawer: nextDrawer,
      currentWord: nextPick.word,
      category: nextPick.category,
      usedWords: nextPick.nextUsedWords,
      roundStartTime: now,
      updatedAt: now,
      lastRoundResult: {
        id: `timeout_${now}`,
        type: 'timeout',
        round: meta.round || 1,
        word: meta.currentWord,
        timestamp: now
      }
    });

    const sysMsg = {
      id: `sys_timeout_${now}`,
      sender: 'system',
      senderName: '系统',
      text: `⏰ 第 ${meta.round || 1} 轮时间到！答案是「${meta.currentWord}」，已互换身份~`,
      isSystem: true,
      isCorrect: false,
      timestamp: now
    };

    if (!state.isLocalMode) {
      const topics = getTopics(state.roomId);
      publishJson(topics.strokes, { round: nextRound, strokes: [] }, { retain: true, qos: 1 });
      publishJson(topics.meta, nextMeta, { retain: true, qos: 1 });
    }
    sendChatMessages([sysMsg]);
    applyMetaUpdate(nextMeta);
  }

  // ---------- 回合结算弹窗 ----------
  function openRoundResultModal(res, meta) {
    state.holdCanvasForModal = true;
    const nextDrawerName =
      meta.drawer === state.myRole
        ? '你'
        : meta.drawer === 'host'
        ? meta.hostName || '房主'
        : meta.guestName || '另一半';

    if (res.type === 'correct') {
      $('roundModalIcon').textContent = '🎉';
      $('roundModalTitle').textContent = '答对啦！';
      $('roundModalDesc').textContent = `${res.guesserName} 秒猜成功！猜词 +2 分，画手 +1 分 💕`;
    } else {
      $('roundModalIcon').textContent = '⏰';
      $('roundModalTitle').textContent = '时间到啦~';
      $('roundModalDesc').textContent = '差一点点就猜出来啦，这幅灵魂画作太抽象了 😂';
    }

    $('roundModalWord').textContent = `「${res.word}」`;
    $('roundModalNext').textContent = `身份已互换：第 ${meta.round} 轮由「${nextDrawerName}」来画`;
    $('modalNextBtn').textContent = `进入第 ${meta.round} 轮 ✨`;
    $('roundModal').classList.remove('hidden');
  }

  function closeRoundModal() {
    state.holdCanvasForModal = false;
    $('roundModal').classList.add('hidden');
    if (state.pendingRoundStrokes !== null) {
      state.strokes = state.pendingRoundStrokes.slice();
      state.pendingRoundStrokes = null;
    }
    redrawCanvasFull();
  }

  // ---------- Canvas 2D 高清绘制与跨机型归一化同步 ----------
  function initCanvasSize(forceRedraw) {
    const canvas = $('drawCanvas');
    const stage = canvas.parentElement;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 2, 3);
    state.canvas = canvas;
    state.ctx = canvas.getContext('2d');
    state.dpr = dpr;
    state.canvasW = rect.width;
    state.canvasH = rect.height;

    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.ctx.lineCap = 'round';
    state.ctx.lineJoin = 'round';

    if (forceRedraw) {
      redrawCanvasFull();
    }
  }

  function clearCanvasSurface() {
    if (!state.ctx) return;
    state.ctx.save();
    state.ctx.fillStyle = '#FFFFFF';
    state.ctx.fillRect(0, 0, state.canvasW, state.canvasH);
    state.ctx.restore();
  }

  function drawStroke(stroke) {
    if (!state.ctx || !stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) {
      return;
    }
    const ctx = state.ctx;
    const w = state.canvasW;
    const h = state.canvasH;
    const lineWidth = Math.max(1.5, (stroke.width || 6) * (w / BASE_CANVAS_WIDTH));

    ctx.save();
    ctx.strokeStyle = stroke.color || '#2D3436';
    ctx.fillStyle = stroke.color || '#2D3436';
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const pts = stroke.points;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * w, pts[0][1] * h, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.beginPath();
    let prevX = pts[0][0] * w;
    let prevY = pts[0][1] * h;
    ctx.moveTo(prevX, prevY);

    for (let i = 1; i < pts.length; i++) {
      const cx = pts[i][0] * w;
      const cy = pts[i][1] * h;
      const mx = (prevX + cx) / 2;
      const my = (prevY + cy) / 2;
      ctx.quadraticCurveTo(prevX, prevY, mx, my);
      prevX = cx;
      prevY = cy;
    }
    ctx.lineTo(prevX, prevY);
    ctx.stroke();
    ctx.restore();
  }

  function redrawCanvasFull() {
    clearCanvasSurface();
    for (const s of state.strokes) {
      drawStroke(s);
    }
    if (state.remoteLiveStroke) {
      drawStroke(state.remoteLiveStroke);
    }
    state.renderedStrokes = state.strokes.slice();
    updateToolbarDisabled();
  }

  function handleCloudStrokes(payload) {
    if (!payload || !state.meta) return;
    if (payload.round !== state.meta.round) return;

    const incoming = Array.isArray(payload.strokes) ? payload.strokes : [];

    // 新回合画手开画时自动收起上一轮弹窗
    if (state.holdCanvasForModal && incoming.length > 0) {
      state.holdCanvasForModal = false;
      state.pendingRoundStrokes = null;
      $('roundModal').classList.add('hidden');
    }
    if (state.holdCanvasForModal) {
      state.pendingRoundStrokes = incoming.slice();
      return;
    }

    // 自己就是画手且正在绘制，不覆盖本地最新状态
    if (isCurrentDrawer() && state.isDrawing) return;

    state.remoteLiveStroke = null;
    state.strokes = incoming.slice();
    redrawCanvasFull();
  }

  function handleRemoteLiveStroke(payload) {
    if (!payload || !state.meta || isCurrentDrawer()) return;
    if (payload.round !== state.meta.round) return;

    if (state.holdCanvasForModal) {
      state.holdCanvasForModal = false;
      $('roundModal').classList.add('hidden');
    }

    state.remoteLiveStroke = payload.stroke || null;
    redrawCanvasFull();
  }

  function pushStrokesToCloud() {
    if (state.isLocalMode || !state.meta) return;
    const topics = getTopics(state.roomId);
    publishJson(
      topics.strokes,
      { round: state.meta.round, strokes: state.strokes },
      { retain: true, qos: 1 }
    );
  }

  function getPointerPoint(e) {
    const rect = state.canvas.getBoundingClientRect();
    return {
      x: clamp(e.clientX - rect.left, 0, state.canvasW),
      y: clamp(e.clientY - rect.top, 0, state.canvasH)
    };
  }

  function toNorm(pt) {
    return [
      Math.round(clamp(pt.x / state.canvasW, 0, 1) * 10000) / 10000,
      Math.round(clamp(pt.y / state.canvasH, 0, 1) * 10000) / 10000
    ];
  }

  function bindCanvasEvents() {
    const canvas = $('drawCanvas');

    canvas.addEventListener('pointerdown', (e) => {
      if (
        !state.meta ||
        !isCurrentDrawer() ||
        state.meta.status !== 'playing' ||
        state.holdCanvasForModal
      ) {
        return;
      }
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);

      const pt = getPointerPoint(e);
      const color = state.isEraser ? '#FFFFFF' : state.currentColor;
      const width = state.isEraser ? 20 : state.currentWidth;

      state.isDrawing = true;
      state.activePointerId = e.pointerId;
      state.drawingRound = state.meta.round;
      state.lastPoint = pt;
      state.lastMidPoint = pt;
      state.lastLivePushAt = 0;
      state.currentStroke = {
        id: `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        color,
        width,
        isEraser: state.isEraser,
        points: [toNorm(pt)]
      };

      const scaledW = Math.max(1.5, width * (state.canvasW / BASE_CANVAS_WIDTH));
      state.ctx.save();
      state.ctx.fillStyle = color;
      state.ctx.beginPath();
      state.ctx.arc(pt.x, pt.y, scaledW / 2, 0, Math.PI * 2);
      state.ctx.fill();
      state.ctx.restore();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!state.isDrawing || e.pointerId !== state.activePointerId || !state.currentStroke) {
        return;
      }
      e.preventDefault();
      const pt = getPointerPoint(e);
      const dx = pt.x - state.lastPoint.x;
      const dy = pt.y - state.lastPoint.y;
      const dist = Math.hypot(dx, dy);
      const minDist = state.currentStroke.points.length > 260 ? 4.5 : 2;
      if (dist < minDist) return;

      const mid = {
        x: (state.lastPoint.x + pt.x) / 2,
        y: (state.lastPoint.y + pt.y) / 2
      };

      const scaledW = Math.max(
        1.5,
        state.currentStroke.width * (state.canvasW / BASE_CANVAS_WIDTH)
      );
      state.ctx.save();
      state.ctx.strokeStyle = state.currentStroke.color;
      state.ctx.lineWidth = scaledW;
      state.ctx.lineCap = 'round';
      state.ctx.lineJoin = 'round';
      state.ctx.beginPath();
      state.ctx.moveTo(state.lastMidPoint.x, state.lastMidPoint.y);
      state.ctx.quadraticCurveTo(state.lastPoint.x, state.lastPoint.y, mid.x, mid.y);
      state.ctx.stroke();
      state.ctx.restore();

      state.currentStroke.points.push(toNorm(pt));
      state.lastPoint = pt;
      state.lastMidPoint = mid;

      // 边画边实时流式推送（每 70ms 节流一次，零卡顿）
      const now = Date.now();
      if (!state.isLocalMode && now - state.lastLivePushAt > 70) {
        state.lastLivePushAt = now;
        publishJson(
          getTopics(state.roomId).live,
          { round: state.drawingRound, stroke: state.currentStroke },
          { qos: 0, retain: false }
        );
      }
    });

    const finishStroke = (e) => {
      if (!state.isDrawing || (e && e.pointerId !== state.activePointerId)) return;
      const finished = state.currentStroke;
      const roundAtStart = state.drawingRound;
      state.isDrawing = false;
      state.activePointerId = null;
      state.currentStroke = null;

      if (!finished || !state.meta || state.meta.round !== roundAtStart) return;

      if (state.lastMidPoint && state.lastPoint) {
        const scaledW = Math.max(1.5, finished.width * (state.canvasW / BASE_CANVAS_WIDTH));
        state.ctx.save();
        state.ctx.strokeStyle = finished.color;
        state.ctx.lineWidth = scaledW;
        state.ctx.lineCap = 'round';
        state.ctx.beginPath();
        state.ctx.moveTo(state.lastMidPoint.x, state.lastMidPoint.y);
        state.ctx.lineTo(state.lastPoint.x, state.lastPoint.y);
        state.ctx.stroke();
        state.ctx.restore();
      }

      state.strokes.push(finished);
      state.renderedStrokes = state.strokes.slice();
      updateToolbarDisabled();
      pushStrokesToCloud();
    };

    canvas.addEventListener('pointerup', finishStroke);
    canvas.addEventListener('pointercancel', finishStroke);
  }

  // ---------- 画手工具与换题 / 自拟词 ----------
  function initToolbarUI() {
    const colorList = $('colorList');
    COLORS.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'color-swatch' + (c.value === state.currentColor ? ' active' : '');
      btn.style.backgroundColor = c.value;
      btn.title = c.name;
      btn.dataset.color = c.value;
      btn.addEventListener('click', () => {
        state.currentColor = c.value;
        state.isEraser = false;
        syncToolbarActiveUI();
      });
      colorList.appendChild(btn);
    });

    const sizeList = $('sizeList');
    BRUSH_SIZES.forEach((s) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'size-btn' + (s.value === state.currentWidth ? ' active' : '');
      btn.dataset.width = String(s.value);
      btn.innerHTML = `<span class="size-dot" style="width:${s.dot}px;height:${s.dot}px"></span><span>${s.label}</span>`;
      btn.addEventListener('click', () => {
        state.currentWidth = s.value;
        state.isEraser = false;
        syncToolbarActiveUI();
      });
      sizeList.appendChild(btn);
    });
  }

  function syncToolbarActiveUI() {
    document.querySelectorAll('.color-swatch').forEach((el) => {
      el.classList.toggle('active', !state.isEraser && el.dataset.color === state.currentColor);
    });
    document.querySelectorAll('.size-btn').forEach((el) => {
      el.classList.toggle(
        'active',
        !state.isEraser && Number(el.dataset.width) === state.currentWidth
      );
    });
    $('eraserBtn').classList.toggle('active', state.isEraser);
    if (isCurrentDrawer()) {
      $('canvasBadge').textContent = state.isEraser ? '橡皮擦模式' : '手指在画布上自由作画';
    }
  }

  function onUndo() {
    if (!isCurrentDrawer() || state.strokes.length === 0) return;
    state.strokes.pop();
    redrawCanvasFull();
    pushStrokesToCloud();
  }

  function onClearCanvas() {
    if (!isCurrentDrawer() || state.strokes.length === 0) return;
    if (!window.confirm('确定要清空当前所有笔画吗？')) return;
    state.strokes = [];
    redrawCanvasFull();
    pushStrokesToCloud();
  }

  function swapWord(word, category, nextUsedWords, sysText) {
    const meta = state.meta;
    if (!meta || !isCurrentDrawer()) return;
    const now = Date.now();

    state.strokes = [];
    redrawCanvasFull();

    const nextMeta = Object.assign({}, meta, {
      currentWord: word,
      category: category || '专属词库',
      usedWords: nextUsedWords || meta.usedWords,
      roundStartTime: meta.status === 'playing' ? now : 0,
      updatedAt: now
    });

    const msg = {
      id: `sys_swap_${now}`,
      sender: 'system',
      senderName: '系统',
      text: sysText || '🔄 画手换了一道新题目，重新开始倒计时~',
      isSystem: true,
      isCorrect: false,
      timestamp: now
    };

    if (!state.isLocalMode) {
      const topics = getTopics(state.roomId);
      publishJson(topics.strokes, { round: nextMeta.round, strokes: [] }, { retain: true, qos: 1 });
      publishJson(topics.meta, nextMeta, { retain: true, qos: 1 });
    }
    sendChatMessages([msg]);
    applyMetaUpdate(nextMeta);
    showToast('已换新题！');
  }

  function onChangeWord() {
    if (!state.meta || !isCurrentDrawer()) return;
    const pick = window.pickRandomWord(state.meta.usedWords, state.meta.currentWord);
    swapWord(pick.word, pick.category, pick.nextUsedWords);
  }

  // ---------- 猜词提交 ----------
  function onGuessSubmit(e) {
    e.preventDefault();
    if (!state.meta || isCurrentDrawer() || state.meta.status !== 'playing') return;

    const input = $('guessInput');
    const text = (input.value || '').trim();
    if (!text) return;
    input.value = '';

    const meta = state.meta;
    const now = Date.now();
    const myName =
      state.myRole === 'host'
        ? meta.hostName || '房主'
        : meta.guestName || '甜蜜猜词官';

    const isCorrect = normalizeAnswer(text) === normalizeAnswer(meta.currentWord);

    if (!isCorrect) {
      sendChatMessages([
        {
          id: `msg_${now}_${Math.random().toString(36).slice(2, 5)}`,
          sender: state.myRole,
          senderName: myName,
          text,
          isSystem: false,
          isCorrect: false,
          timestamp: now
        }
      ]);
      return;
    }

    // 答对啦！双方加分并自动互换身份进入下一轮
    const drawerRole = meta.drawer || 'host';
    const nextDrawer = drawerRole === 'host' ? 'guest' : 'host';
    const nextRound = (meta.round || 1) + 1;
    const nextPick = window.pickRandomWord(meta.usedWords, meta.currentWord);

    const nextScores = {
      host: (meta.scores && meta.scores.host) || 0,
      guest: (meta.scores && meta.scores.guest) || 0
    };
    nextScores[state.myRole] += 2;
    nextScores[drawerRole] += 1;

    const nextMeta = Object.assign({}, meta, {
      round: nextRound,
      drawer: nextDrawer,
      currentWord: nextPick.word,
      category: nextPick.category,
      usedWords: nextPick.nextUsedWords,
      scores: nextScores,
      roundStartTime: now + 2000,
      updatedAt: now,
      lastRoundResult: {
        id: `correct_${now}`,
        type: 'correct',
        round: meta.round || 1,
        word: meta.currentWord,
        guesserName: myName,
        timestamp: now
      }
    });

    const msgs = [
      {
        id: `msg_${now}_ok`,
        sender: state.myRole,
        senderName: myName,
        text: `🎉 猜对啦！答案就是「${meta.currentWord}」`,
        isSystem: false,
        isCorrect: true,
        timestamp: now
      },
      {
        id: `sys_${now}_next`,
        sender: 'system',
        senderName: '系统',
        text: `✨ 得分更新！第 ${nextRound} 轮开始，已互换画手与猜词者~`,
        isSystem: true,
        isCorrect: false,
        timestamp: now + 1
      }
    ];

    if (!state.isLocalMode) {
      const topics = getTopics(state.roomId);
      publishJson(topics.strokes, { round: nextRound, strokes: [] }, { retain: true, qos: 1 });
      publishJson(topics.meta, nextMeta, { retain: true, qos: 1 });
    }
    sendChatMessages(msgs);
    applyMetaUpdate(nextMeta);
  }

  // ---------- 保存灵魂画作（兼容微信长按存图 + 桌面一键下载） ----------
  function onSaveDrawing() {
    if (!state.canvas || state.strokes.length === 0) {
      showToast('画布还是空的，画两笔再存吧~');
      return;
    }

    const dataUrl = state.canvas.toDataURL('image/png');
    state.lastSavedDataUrl = dataUrl;
    $('savePreviewImg').src = dataUrl;
    $('saveModal').classList.remove('hidden');
  }

  function triggerDownloadPng() {
    if (!state.lastSavedDataUrl) return;
    const a = document.createElement('a');
    a.href = state.lastSavedDataUrl;
    a.download = `灵魂画作_${state.roomId}_${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast('图片下载已开始 🖼️');
  }

  function getInviteUrl() {
    const u = new URL(window.location.href);
    u.searchParams.set('room', state.roomId);
    return u.toString();
  }

  // ---------- 初始化入口 ----------
  function boot() {
    $('nicknameInput').value = state.nickname;

    // 读取邀请链接 ?room=0520
    const params = new URLSearchParams(window.location.search);
    const inviteRoom = (params.get('room') || '').replace(/\D/g, '').slice(0, 4);
    if (inviteRoom) {
      $('roomIdInput').value = inviteRoom;
      $('inviteBanner').textContent = `💌 Ta 邀请你加入房间 ${inviteRoom}，直接点击下方「加入房间」即可开玩！`;
      $('inviteBanner').classList.remove('hidden');
    }

    initToolbarUI();
    bindCanvasEvents();

    // 预连接实时通道，减少创建/加入等待
    connectMQTT().catch(() => {
      setLobbyNet('', '点击按钮时自动连接');
    });

    // 首页事件
    $('roomIdInput').addEventListener('input', (e) => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
    });
    $('randomRoomBtn').addEventListener('click', () => {
      $('roomIdInput').value = generateRoomId();
      $('inviteBanner').classList.add('hidden');
    });
    $('createRoomBtn').addEventListener('click', onCreateRoom);
    $('joinRoomBtn').addEventListener('click', onJoinRoom);
    $('localDemoBtn').addEventListener('click', onStartLocalDemo);

    // 游戏页事件
    $('leaveBtn').addEventListener('click', leaveRoom);
    $('roomCopyPill').addEventListener('click', () =>
      copyText(getInviteUrl(), `已复制房间 ${state.roomId} 邀请链接，快发到微信给 Ta！`)
    );
    $('copyRoomOnlyBtn').addEventListener('click', () =>
      copyText(state.roomId, `房间号 ${state.roomId} 已复制`)
    );
    $('copyInviteLinkBtn').addEventListener('click', () =>
      copyText(getInviteUrl(), '专属邀请链接已复制，发给微信里的 Ta 点开即玩！')
    );

    $('localSwitchBtn').addEventListener('click', () => {
      if (!state.isLocalMode || !state.meta) return;
      state.myRole = state.myRole === 'host' ? 'guest' : 'host';
      renderHeaderAndPrompt(state.meta, isCurrentDrawer());
      showToast(isCurrentDrawer() ? '已切到：画手视角 🎨' : '已切到：猜词者视角 💭');
    });

    $('eraserBtn').addEventListener('click', () => {
      state.isEraser = !state.isEraser;
      syncToolbarActiveUI();
    });
    $('undoBtn').addEventListener('click', onUndo);
    $('clearBtn').addEventListener('click', onClearCanvas);
    $('changeWordBtn').addEventListener('click', onChangeWord);
    $('saveArtBtn').addEventListener('click', onSaveDrawing);
    $('modalSaveBtn').addEventListener('click', onSaveDrawing);
    $('modalNextBtn').addEventListener('click', closeRoundModal);
    $('closeSaveModalBtn').addEventListener('click', () => $('saveModal').classList.add('hidden'));
    $('downloadPngBtn').addEventListener('click', triggerDownloadPng);
    $('guessForm').addEventListener('submit', onGuessSubmit);

    // 自拟题目弹窗
    $('customWordBtn').addEventListener('click', () => {
      $('customWordInput').value = '';
      $('customCatInput').value = '';
      $('customWordModal').classList.remove('hidden');
      setTimeout(() => $('customWordInput').focus(), 50);
    });
    $('cancelCustomBtn').addEventListener('click', () =>
      $('customWordModal').classList.add('hidden')
    );
    $('confirmCustomBtn').addEventListener('click', () => {
      const w = ($('customWordInput').value || '').trim();
      if (!w) {
        showToast('请输入题目词语哦');
        return;
      }
      const c = ($('customCatInput').value || '').trim() || '秘密彩蛋';
      $('customWordModal').classList.add('hidden');
      swapWord(w, c, state.meta.usedWords, '✏️ 画手出了一道私人定制题目！');
    });

    // 窗口旋转/尺寸变化时高清重绘
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if ($('gameView').classList.contains('hidden')) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => initCanvasSize(true), 120);
    });
  }

  boot();
})();
