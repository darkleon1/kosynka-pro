// --- Адаптер VK Mini Apps (VK Bridge) + VK Storage + безопасный локальный фолбек ---
const VK_STORAGE_KEYS = {
  settings: 'kosynka_pro_settings_v1',
  profile: 'kosynka_pro_player_profile_v2',
  leaderboard: 'kosynka_pro_leaderboard_entry_v1'
};

const platform = {
  bridge: null,
  lang: 'ru',
  isPausedBySystem: false,
  gameplayActive: false,
  vkUser: null,
  vkFriends: [],
  friendsAccessDenied: false,

  _getBridge() {
    if (this.bridge) return this.bridge;
    if (window.vkBridge && typeof window.vkBridge.send === 'function') {
      this.bridge = window.vkBridge;
      return this.bridge;
    }
    return null;
  },

  _detectInitialLang() {
    const params = new URLSearchParams(window.location.search || '');
    const vkLang = (params.get('vk_language') || navigator.language || 'ru').toLowerCase();
    return vkLang.startsWith('en') ? 'en' : 'ru';
  },

  async init() {
    this.lang = this._detectInitialLang();
    applyLocalization();

    if (!this._getBridge()) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 600);
        window.addEventListener('vk-bridge-ready', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }

    const bridge = this._getBridge();
    if (!bridge) {
      syncProfileUI();
      renderFriendsLeaderboard();
      return;
    }

    try {
      if (typeof bridge.subscribe === 'function') {
        bridge.subscribe((event) => {
          const detail = event && event.detail;
          if (!detail) return;
          if (detail.type === 'VKWebAppUpdateConfig' && detail.data?.lang) {
            const nextLang = String(detail.data.lang).toLowerCase().startsWith('en') ? 'en' : 'ru';
            if (nextLang !== this.lang) {
              this.lang = nextLang;
              applyLocalization();
              syncProfileUI();
              renderFriendsLeaderboard();
            }
          }
        });
      }

      await bridge.send('VKWebAppInit');
      await this.loadVkUserProfile();
      await this.syncCloudStateOnInit();
      await this.loadVkFriends(false);
    } catch (_) {
      syncProfileUI();
      renderFriendsLeaderboard();
    }
  },

  async storageGet(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    const result = {};
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.send !== 'function') return result;
    try {
      const res = await bridge.send('VKWebAppStorageGet', { keys: list });
      const items = Array.isArray(res?.keys) ? res.keys : [];
      for (const item of items) {
        if (item && item.key && typeof item.value === 'string' && item.value.length > 0) {
          result[item.key] = item.value;
        }
      }
    } catch (_) {}
    return result;
  },

  async storageSet(key, value) {
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.send !== 'function') return false;
    try {
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      await bridge.send('VKWebAppStorageSet', {
        key: String(key),
        value: serialized
      });
      return true;
    } catch (_) {
      return false;
    }
  },

  async syncCloudStateOnInit() {
    const cloud = await this.storageGet([
      VK_STORAGE_KEYS.settings,
      VK_STORAGE_KEYS.profile
    ]);

    if (cloud[VK_STORAGE_KEYS.settings]) {
      try {
        const parsedSettings = JSON.parse(cloud[VK_STORAGE_KEYS.settings]);
        applyParsedSettings(parsedSettings);
        localStorage.setItem(SETTINGS_STORAGE_KEY, cloud[VK_STORAGE_KEYS.settings]);
        applySettingsUI();
      } catch (_) {}
    }

    if (cloud[VK_STORAGE_KEYS.profile]) {
      try {
        const parsedProfile = JSON.parse(cloud[VK_STORAGE_KEYS.profile]);
        const localRaw = localStorage.getItem(PROFILE_STORAGE_KEY);
        const localProfile = normalizePlayerProfile(localRaw ? JSON.parse(localRaw) : playerProfile);
        const remoteProfile = normalizePlayerProfile(parsedProfile);
        playerProfile = mergePlayerProfiles(localProfile, remoteProfile);
        savePlayerProfile(false);
        syncProfileUI();
      } catch (_) {}
    }

    await this.publishMyLeaderboardRecord();
  },

async publishMyLeaderboardRecord() {
    const entry = {
      id: this.vkUser?.id || 'me',
      name: this.vkUser?.name || meProfile.name || (this.lang === 'en' ? 'You' : 'Вы'),
      avatar: this.vkUser?.avatar || meProfile.avatar || defaultAvatarSrc,
      score: Number(playerProfile.bestScore) || 0,
      wins: Number(playerProfile.wins) || 0,
      streak: Number(playerProfile.streak) || 0,
      updatedAt: Date.now()
    };
    try {
      localStorage.setItem(VK_STORAGE_KEYS.leaderboard, JSON.stringify(entry));
    } catch (_) {}
    await this.storageSet(VK_STORAGE_KEYS.leaderboard, entry);
  },

  async loadVkUserProfile() {
    const bridge = this._getBridge();
    if (!bridge) return;
    try {
      const user = await bridge.send('VKWebAppGetUserInfo');
      if (user && (user.first_name || user.last_name)) {
        const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim();
        this.vkUser = {
          id: user.id ? String(user.id) : 'me',
          name: fullName || (this.lang === 'en' ? 'You' : 'Вы'),
          avatar: user.photo_200 || user.photo_100 || defaultAvatarSrc
        };
        syncProfileUI();
        renderFriendsLeaderboard();
      }
    } catch (_) {}
  },

  async loadVkFriends(interactiveRequest = false) {
    const bridge = this._getBridge();
    if (!bridge) {
      this.friendsAccessDenied = false;
      this.vkFriends = [];
      renderFriendsLeaderboard();
      return;
    }

    try {
      const data = await bridge.send('VKWebAppGetFriends', { multi: true });
      const rawList = Array.isArray(data)
        ? data
        : (Array.isArray(data?.users) ? data.users : []);

      // Примечание: VKWebAppStorageGet не читает произвольные чужие ключи с суффиксом _id без своего бэкенда.
      // Поэтому реальные очки/победы друзей подтягиваются только если в будущем подключишь свой API.
      this.vkFriends = rawList
        .filter((u) => u && (u.first_name || u.last_name))
        .map((u, idx) => {
          const uid = String(u.id || `vk_friend_${idx}`);
          return {
            id: uid,
            name: `${u.first_name || ''} ${u.last_name || ''}`.trim() || `Friend ${idx + 1}`,
            avatar: u.photo_100 || u.photo_200 || defaultAvatarSrc,
            score: 0,
            wins: 0,
            hasRealStats: false,
            isMe: false
          };
        });

      this.friendsAccessDenied = this.vkFriends.length === 0 && interactiveRequest;
    } catch (_) {
      this.friendsAccessDenied = true;
    }

    renderFriendsLeaderboard();
  },

  async inviteFriend() {
    const bridge = this._getBridge();
    if (!bridge) return false;
    try {
      await bridge.send('VKWebAppInviteBox');
      sfx.reward();
      return true;
    } catch (_) {
      return false;
    }
  },

  async shareText(message) {
    const textToShare = String(message || '').trim();
    const shareUrl = window.location.href && window.location.href.startsWith('http')
      ? window.location.href
      : 'https://vk.com';
    const bridge = this._getBridge();

    if (bridge && typeof bridge.send === 'function') {
      try {
        await bridge.send('VKWebAppShare', {
          link: shareUrl,
          text: textToShare
        });
        sfx.reward();
        return true;
      } catch (_) {
        try {
          await bridge.send('VKWebAppShare', { link: shareUrl });
          sfx.reward();
          return true;
        } catch (__) {
          return false;
        }
      }
    }

    if (textToShare && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(`${textToShare} ${shareUrl}`.trim());
        sfx.reward();
        return true;
      } catch (_) {}
    }
    return false;
  },

  async markReady() {
    const bridge = this._getBridge();
    if (!bridge || typeof bridge.send !== 'function') return;
    try {
      await bridge.send('VKWebAppInit');
    } catch (_) {}
  },

  gameplayStart() {
    if (this.gameplayActive || this.isPausedBySystem || isModalOpen()) return;
    this.gameplayActive = true;
    try {} catch (_) {}
  },

  gameplayStop() {
    if (!this.gameplayActive) return;
    this.gameplayActive = false;
    try {} catch (_) {}
  },

  syncGameplayState() {
    if (!gameStarted || isCelebratingWin || currentRoundSettled || this.isPausedBySystem || isModalOpen()) {
      this.gameplayStop();
    } else {
      this.gameplayStart();
    }
  },

  setSystemPause(paused) {
    const nextPaused = Boolean(paused);
    if (this.isPausedBySystem === nextPaused) return;
    this.isPausedBySystem = nextPaused;

    if (this.isPausedBySystem) {
      pauseAutoCompleteLoop();
      this.gameplayStop();
      if (audioCtx && audioCtx.state === 'running') {
        audioCtx.suspend().catch(() => {});
      }
    } else {
      if (audioCtx && soundEnabled && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      this.syncGameplayState();
      if (isAutoCompleting && !isModalOpen() && !isCelebratingWin) {
        scheduleNextAutoCompleteStep();
      }
    }
  },

  async showRewardedAdv() {
    const prevSound = soundEnabled;
    soundEnabled = false;
    pauseAutoCompleteLoop();
    platform.gameplayStop();
    if (audioCtx && audioCtx.state === 'running') {
      try { await audioCtx.suspend(); } catch (_) {}
    }

    let rewarded = false;
    const bridge = this._getBridge();

    try {
      if (bridge && typeof bridge.send === 'function') {
        let adAvailable = true;
        try {
          const checkRes = await bridge.send('VKWebAppCheckNativeAds', { ad_format: 'reward' });
          if (checkRes && checkRes.result === false) {
            adAvailable = false;
          }
        } catch (_) {}

        if (adAvailable) {
          const adRes = await bridge.send('VKWebAppShowNativeAds', { ad_format: 'reward' });
          rewarded = Boolean(adRes && (adRes.result === true || adRes.status === 'rewarded'));
        } else {
          rewarded = false;
        }
      } else {
        rewarded = true;
      }
    } catch (_) {
      rewarded = false;
    } finally {
      soundEnabled = prevSound;
      if (!this.isPausedBySystem && soundEnabled && audioCtx && audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch (_) {}
      }
      this.syncGameplayState();
      if (isAutoCompleting && !this.isPausedBySystem && !isModalOpen() && !isCelebratingWin) {
        scheduleNextAutoCompleteStep();
      }
    }
    return rewarded;
  },

  async showFullscreenAdv() {
    const prevSound = soundEnabled;
    soundEnabled = false;
    pauseAutoCompleteLoop();
    platform.gameplayStop();
    if (audioCtx && audioCtx.state === 'running') {
      try { await audioCtx.suspend(); } catch (_) {}
    }

    let wasShown = false;
    const bridge = this._getBridge();

    try {
      if (bridge && typeof bridge.send === 'function') {
        const res = await bridge.send('VKWebAppShowNativeAds', { ad_format: 'interstitial' });
        wasShown = Boolean(res && res.result);
      }
    } catch (_) {
      wasShown = false;
    } finally {
      soundEnabled = prevSound;
      if (!this.isPausedBySystem && soundEnabled && audioCtx && audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch (_) {}
      }
      this.syncGameplayState();
      if (isAutoCompleting && !this.isPausedBySystem && !isModalOpen() && !isCelebratingWin) {
        scheduleNextAutoCompleteStep();
      }
    }
    return wasShown;
  }
};

// --- Автоопределение языка и словари (RU / EN) ---
const I18N = {
  ru: {
    pageTitle: 'Косынка Pro',
    badge: 'КОСЫНКА PRO',
    welcomeTitle: 'Здравствуйте!',
    welcomeLead: 'Добро пожаловать в классическую косынку. Тяни карты мышкой или пальцем, собирай все 52 карты по мастям от туза до короля и ставь новые рекорды.',
    slide1Title: '1. Перетаскивай, кликай и делай дабл-клик',
    slide1Desc: 'Чередуй красные и черные карты по убыванию. Двойной клик по верхней карте кидает её в дом, а повторный клик ищет подходящий столбец.',
    slide2Title: '2. Финальный автосбор и подсказки',
    slide2Desc: 'Когда колода собрана и остаётся докинуть карты в дома, появляется автосбор. Подсказок на старте 3 — пополняй за рекламу.',
    slide3Title: '3. Расклад дня, друзья и ачивки',
    slide3Desc: 'Проходи расклад дня, соревнуйся с друзьями в рейтинге, открывай достижения и делись успехами в ВК.',
    modeLabel: 'Режим колоды:',
    draw1: 'По 1 карте',
    draw3: 'По 3 карты',
    dailyTag: 'Расклад дня',
    welcomeHint: 'Листай свайпом, колёсиком, точками или кнопкой',
    nextSlide: 'Листать →',
    continueBtn: 'Продолжить',
    closeBtn: 'Закрыть',
    doneBtn: 'Готово',
    modeAll: 'Общее',
    mode1Card: 'По 1 карте',
    mode3Cards: 'По 3 карты',
    gamesWord: 'игр',
    winsWord: 'Побед:',
    achievementsTitle: '🏅 Достижения',
    achievementUnlockedLabel: 'Достижение открыто',
    achRepostBtn: '📣 Репост',
    achCardStreak10Title: '10 карт подряд',
    achCardStreak10Desc: 'Отправить 10 карт подряд в дома без прерывания',
    achWinStreak3Title: '3 победы подряд',
    achWinStreak3Desc: 'Выиграть 3 партии подряд',
    achDailyTitle: 'Покоритель дня',
    achDailyDesc: 'Пройти Расклад дня',
    achDraw3WinTitle: 'Мастер 3 карт',
    achDraw3WinDesc: 'Выиграть в режиме «По 3 карты»',
    statPlayed: 'Сыграно',
    statWins: 'Выиграно',
    statLosses: 'Проиграно',
    statWinrate: 'Винрейт',
    statStreak: 'Серия побед',
    statBestStreak: 'Лучшая серия',
    statBestScore: 'Лучший счёт',
    statBestTime: 'Мин. время победы',
    statTotalTime: 'Всего времени в игре',
    friendsBtn: '👥 Друзья',
    friendsTitle: '👥 Друзья и рейтинг',
    friendsRefreshBtn: '🔄 Обновить',
    friendsInviteBtn: '➕ Позвать',
    friendsGrantBtn: 'Разрешить доступ к друзьям',
    friendsClosedNotice: 'Похоже, доступ к списку друзей закрыт в настройках приватности или не выдан. Разрешите доступ к друзьям, чтобы видеть рейтинг среди друзей и звать их в игру!',
    friendsEmptyNotice: 'Пока в списке друзей никого нет или запуск идёт вне ВКонтакте. Позови друзей в игру, чтобы посоревноваться в рекордах!',
    friendsRecordLabel: 'Рекорд',
    friendsWinsShort: 'Побед',
    shareRecordBtn: '📣 Поделиться рекордом',
    shareWinBtn: '📣 Поделиться победой',
    hintInviteBtn: '➕ Пригласить друга',
    hintShareBtn: '📣 Поделиться',
    dailyBtn: '📅 Расклад дня',
    dailyDoneText: 'Расклад дня: пройден ✓',
    dailyNotDoneText: 'Расклад дня: не пройден',
    movesLabel: 'Ходы:',
    scoreLabel: 'Очки:',
    timeLabel: 'Время:',
    autowinBtn: '⚡ Автосбор',
    hintBtnPrefix: '💡 Подсказка',
    undoBtn: 'Отмена',
    restartDealBtn: '↻ Сначала',
    settingsBtn: '⚙️ Настройки',
    settingsTitle: '⚙️ Настройки',
    settingDrawLabel: 'Режим колоды (применится к новой сдаче)',
    settingThemeLabel: 'Фон стола',
    settingBackLabel: 'Рубашка карт',
    settingSoundLabel: 'Звук',
    themeEmerald: '🌲 Изумруд',
    themeOcean: '🌊 Глубокий синий',
    themeBurgundy: '🍷 Бордовый',
    themeGraphite: '🌑 Графит',
    backBlue: '🔷 Синий ромб',
    backGold: '✨ Золотая сетка',
    backCrimson: '♦️ Красная классика',
    backCyber: '⚡ Неон',
    newGameBtn: 'Новая игра',
    soundOn: '🔊 Звук включен',
    soundOff: '🔇 Звук выключен',
    hintModalTitle: 'Подсказки закончились',
    hintModalDesc: 'Посмотри короткую рекламу, чтобы пополнить запас подсказок или позови друзей в игру:',
    watchAdHints: '📺 Посмотреть рекламу (+3 подсказки)',
    winTag: 'КОЛОДА СОБРАНА (52/52)',
    winTitle: 'ВЫ ВЫИГРАЛИ!',
    playAgain: 'Сыграть ещё',
    loseTitle: 'Ходы закончились',
    loseCloseBtn: 'Посмотреть стол',
    loseDescFallback: 'Свободных ходов больше нет. Можно отменить последний ход, перезапустить расклад или начать новую игру.'
  },
  en: {
    pageTitle: 'Klondike Pro',
    badge: 'KLONDIKE PRO',
    welcomeTitle: 'Welcome!',
    welcomeLead: 'Welcome to classic Klondike Solitaire. Drag cards with mouse or touch, build all 52 cards by suit from Ace to King, and beat top scores.',
    slide1Title: '1. Drag, Click & Double-Click',
    slide1Desc: 'Alternate red and black cards in descending order. Double-click a top card to send it home or click again to find a valid column.',
    slide2Title: '2. Final Auto-Complete & Hints',
    slide2Desc: 'Auto-Complete appears once the deck is solved and ready to fly home. Start with 3 hints and earn more via rewarded ads.',
    slide3Title: '3. Daily Deal, Friends & Achievements',
    slide3Desc: 'Complete the daily deal, compete in the friends leaderboard, unlock achievements, and share wins on VK.',
    modeLabel: 'Draw mode:',
    draw1: '1 card',
    draw3: '3 cards',
    dailyTag: 'Daily Deal',
    welcomeHint: 'Swipe, scroll, tap dots or use the button',
    nextSlide: 'Next →',
    continueBtn: 'Continue',
    closeBtn: 'Close',
    doneBtn: 'Done',
    modeAll: 'All Games',
    mode1Card: '1 Card',
    mode3Cards: '3 Cards',
    gamesWord: 'games',
    winsWord: 'Wins:',
    achievementsTitle: '🏅 Achievements',
    achievementUnlockedLabel: 'Achievement Unlocked',
    achRepostBtn: '📣 Share',
    achCardStreak10Title: '10 Cards in a Row',
    achCardStreak10Desc: 'Send 10 cards in a row to foundations without breaking the chain',
    achWinStreak3Title: '3 Wins in a Row',
    achWinStreak3Desc: 'Win 3 games consecutively',
    achDailyTitle: 'Daily Challenger',
    achDailyDesc: 'Complete today’s Daily Deal',
    achDraw3WinTitle: '3-Card Master',
    achDraw3WinDesc: 'Win a game in 3-Card draw mode',
    statPlayed: 'Played',
    statWins: 'Won',
    statLosses: 'Lost',
    statWinrate: 'Win rate',
    statStreak: 'Win streak',
    statBestStreak: 'Best streak',
    statBestScore: 'Best score',
    statBestTime: 'Fastest win',
    statTotalTime: 'Total play time',
    friendsBtn: '👥 Friends',
    friendsTitle: '👥 Friends & Leaderboard',
    friendsRefreshBtn: '🔄 Refresh',
    friendsInviteBtn: '➕ Invite',
    friendsGrantBtn: 'Allow friends access',
    friendsClosedNotice: 'Friends access seems restricted or not granted. Allow friends access to see the friends leaderboard and invite friends!',
    friendsEmptyNotice: 'No VK friends loaded yet or running outside VK. Invite friends to compare scores!',
    friendsRecordLabel: 'Best',
    friendsWinsShort: 'Wins',
    shareRecordBtn: '📣 Share Record',
    shareWinBtn: '📣 Share Win',
    hintInviteBtn: '➕ Invite Friend',
    hintShareBtn: '📣 Share',
    dailyBtn: '📅 Daily Deal',
    dailyDoneText: 'Daily deal: completed ✓',
    dailyNotDoneText: 'Daily deal: not completed',
    movesLabel: 'Moves:',
    scoreLabel: 'Score:',
    timeLabel: 'Time:',
    autowinBtn: '⚡ Auto-Win',
    hintBtnPrefix: '💡 Hint',
    undoBtn: 'Undo',
    restartDealBtn: '↻ Restart',
    settingsBtn: '⚙️ Settings',
    settingsTitle: '⚙️ Settings',
    settingDrawLabel: 'Draw mode (applies to next deal)',
    settingThemeLabel: 'Table theme',
    settingBackLabel: 'Card back',
    settingSoundLabel: 'Sound',
    themeEmerald: '🌲 Emerald',
    themeOcean: '🌊 Deep Blue',
    themeBurgundy: '🍷 Burgundy',
    themeGraphite: '🌑 Graphite',
    backBlue: '🔷 Blue Diamond',
    backGold: '✨ Gold Grid',
    backCrimson: '♦️ Crimson Classic',
    backCyber: '⚡ Neon',
    newGameBtn: 'New Game',
    soundOn: '🔊 Sound On',
    soundOff: '🔇 Sound Off',
    hintModalTitle: 'Out of Hints',
    hintModalDesc: 'Watch a short ad to get more hints or invite friends to play:',
    watchAdHints: '📺 Watch Ad (+3 hints)',
    winTag: 'DECK COMPLETED (52/52)',
    winTitle: 'YOU WON!',
    playAgain: 'Play Again',
    loseTitle: 'No Moves Left',
    loseCloseBtn: 'View Board',
    loseDescFallback: 'No valid moves remaining. Undo your last move, restart this deal, or start a new game.'
  }
};

function t(key) {
  const dict = I18N[platform.lang] || I18N.ru;
  return dict[key] ?? I18N.ru[key] ?? key;
}

function setTextContent(selector, text) {
  const el = document.querySelector(selector);
  if (el) el.textContent = text;
}

function applyLocalization() {
  document.documentElement.lang = platform.lang;
  document.title = t('pageTitle');

  setTextContent('.welcome-badge', t('badge'));
  setTextContent('#welcome-card h1', t('welcomeTitle'));
  setTextContent('.welcome-lead', t('welcomeLead'));

  const slideEls = document.querySelectorAll('#welcome-slides .slide');
  if (slideEls[0]) {
    const ti = slideEls[0].querySelector('.slide-title');
    const de = slideEls[0].querySelector('.slide-desc');
    if (ti) ti.textContent = t('slide1Title');
    if (de) de.textContent = t('slide1Desc');
  }
  if (slideEls[1]) {
    const ti = slideEls[1].querySelector('.slide-title');
    const de = slideEls[1].querySelector('.slide-desc');
    if (ti) ti.textContent = t('slide2Title');
    if (de) de.textContent = t('slide2Desc');
  }
  if (slideEls[2]) {
    const ti = slideEls[2].querySelector('.slide-title');
    const de = slideEls[2].querySelector('.slide-desc');
    if (ti) ti.textContent = t('slide3Title');
    if (de) de.textContent = t('slide3Desc');
  }

  setTextContent('.mode-picker-label', t('modeLabel'));
  document.querySelectorAll('.mode-btn[data-draw-mode="1"], [data-set-draw="1"]').forEach((b) => {
    b.textContent = t('draw1');
  });
  document.querySelectorAll('.mode-btn[data-draw-mode="3"], [data-set-draw="3"]').forEach((b) => {
    b.textContent = t('draw3');
  });
  setTextContent('.welcome-hint', t('welcomeHint'));
  setTextContent('#btn-next-slide', t('nextSlide'));
  setTextContent('#btn-continue', t('continueBtn'));

  const statLabels = document.querySelectorAll('.topbar .stats .stat-label');
  if (statLabels[0]) statLabels[0].textContent = t('movesLabel');
  if (statLabels[1]) statLabels[1].textContent = t('scoreLabel');
  if (statLabels[2]) statLabels[2].textContent = t('timeLabel');

  setTextContent('#btn-friends', t('friendsBtn'));
  setTextContent('#friends-title', t('friendsTitle'));
  setTextContent('#btn-friends-refresh', t('friendsRefreshBtn'));
  setTextContent('#btn-friends-invite', t('friendsInviteBtn'));
  setTextContent('#btn-friends-grant', t('friendsGrantBtn'));
  setTextContent('#btn-friends-close', t('closeBtn'));
  setTextContent('#btn-ach-repost', t('achRepostBtn'));
  setTextContent('#btn-profile-share', t('shareRecordBtn'));
  setTextContent('#btn-win-share', t('shareWinBtn'));
  setTextContent('#btn-hint-invite', t('hintInviteBtn'));
  setTextContent('#btn-hint-share', t('hintShareBtn'));

  setTextContent('#btn-daily-text', t('dailyBtn'));
  setTextContent('#btn-autowin', t('autowinBtn'));
  setTextContent('#btn-undo', t('undoBtn'));
  setTextContent('#btn-restart-deal', t('restartDealBtn'));
  setTextContent('#btn-settings', t('settingsBtn'));
  setTextContent('#settings-title', t('settingsTitle'));
  setTextContent('#setting-draw-label', t('settingDrawLabel'));
  setTextContent('#setting-theme-label', t('settingThemeLabel'));
  setTextContent('#setting-back-label', t('settingBackLabel'));
  setTextContent('#setting-sound-label', t('settingSoundLabel'));
  setTextContent('[data-set-theme="emerald"]', t('themeEmerald'));
  setTextContent('[data-set-theme="ocean"]', t('themeOcean'));
  setTextContent('[data-set-theme="burgundy"]', t('themeBurgundy'));
  setTextContent('[data-set-theme="graphite"]', t('themeGraphite'));
  setTextContent('[data-set-back="blue"]', t('backBlue'));
  setTextContent('[data-set-back="gold"]', t('backGold'));
  setTextContent('[data-set-back="crimson"]', t('backCrimson'));
  setTextContent('[data-set-back="cyber"]', t('backCyber'));
  setTextContent('#btn-settings-close', t('doneBtn'));
  setTextContent('#btn-new', t('newGameBtn'));

  updateHintsUI();

  setTextContent('#hint-modal h2', t('hintModalTitle'));
  setTextContent('#hint-modal .modal-box > p', t('hintModalDesc'));
  setTextContent('#btn-hint-ad', t('watchAdHints'));
  setTextContent('#btn-hint-close', t('closeBtn'));

  setTextContent('.win-tag', t('winTag'));
  setTextContent('.win-title', t('winTitle'));
  setTextContent('#btn-win-new', t('playAgain'));
  setTextContent('#btn-lose-new', t('newGameBtn'));
  setTextContent('#btn-lose-restart', t('restartDealBtn'));
  setTextContent('#btn-lose-undo', t('undoBtn'));
  setTextContent('#btn-lose-close', t('loseCloseBtn'));
  setTextContent('#lose-modal h2', t('loseTitle'));

  const modeCards = document.querySelectorAll('.mode-stat-card');
  if (modeCards[0]) {
    const titleEl = modeCards[0].querySelector('.mode-card-title');
    if (titleEl) titleEl.textContent = t('modeAll');
  }
  if (modeCards[1]) {
    const titleEl = modeCards[1].querySelector('.mode-card-title');
    if (titleEl) titleEl.textContent = t('mode1Card');
  }
  if (modeCards[2]) {
    const titleEl = modeCards[2].querySelector('.mode-card-title');
    if (titleEl) titleEl.textContent = t('mode3Cards');
  }

  document.querySelectorAll('.mode-wins-label').forEach((el) => {
    el.textContent = `${t('winsWord')} `;
  });

  const profileStatLabels = document.querySelectorAll('.profile-stat-label');
  if (profileStatLabels[0]) profileStatLabels[0].textContent = t('statPlayed');
  if (profileStatLabels[1]) profileStatLabels[1].textContent = t('statWins');
  if (profileStatLabels[2]) profileStatLabels[2].textContent = t('statLosses');
  if (profileStatLabels[3]) profileStatLabels[3].textContent = t('statWinrate');
  if (profileStatLabels[4]) profileStatLabels[4].textContent = t('statStreak');
  if (profileStatLabels[5]) profileStatLabels[5].textContent = t('statBestStreak');
  if (profileStatLabels[6]) profileStatLabels[6].textContent = t('statBestScore');
  if (profileStatLabels[7]) profileStatLabels[7].textContent = t('statBestTime');
  if (profileStatLabels[8]) profileStatLabels[8].textContent = t('statTotalTime');

  setTextContent('#achievements-title', t('achievementsTitle'));
  setTextContent('#btn-profile-close', t('closeBtn'));

  if (typeof applySettingsUI === 'function') applySettingsUI();
  if (typeof syncProfileUI === 'function') syncProfileUI();
  if (typeof renderFriendsLeaderboard === 'function') renderFriendsLeaderboard();
  if (typeof updateWinTextUI === 'function') updateWinTextUI();
  if (typeof updateLoseTextUI === 'function') updateLoseTextUI();
}

function isModalOpen() {
  const modalIds = ['friends-modal', 'profile-modal', 'settings-modal', 'hint-modal', 'win-modal', 'lose-modal'];
  return modalIds.some((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  });
}

function setModalVisibility(modalEl, open) {
  if (!modalEl) return;
  modalEl.classList.toggle('hidden', !open);
  platform.syncGameplayState();
}

// --- Карточные звуки (Web Audio API) ---
let soundEnabled = true;
let audioCtx = null;
let noiseBuffer = null;

function initOrResumeAudio() {
  if (!soundEnabled || platform.isPausedBySystem) return null;
  try {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return null;
      audioCtx = new AudioContextClass();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    if (!noiseBuffer) {
      const sampleRate = audioCtx.sampleRate;
      const length = Math.floor(sampleRate * 0.5);
      const buffer = audioCtx.createBuffer(1, length, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) channel[i] = Math.random() * 2 - 1;
      noiseBuffer = buffer;
    }
    return audioCtx;
  } catch (_) {
    return null;
  }
}

window.addEventListener('pointerdown', () => {
  initOrResumeAudio();
}, { passive: true });

document.addEventListener('visibilitychange', () => {
  platform.setSystemPause(document.hidden);
});

window.addEventListener('blur', () => {
  platform.setSystemPause(true);
});

window.addEventListener('focus', () => {
  if (!document.hidden) platform.setSystemPause(false);
});

function playNoiseLayer({ duration = 0.06, filterType = 'bandpass', freqStart = 2000, freqEnd = 900, q = 1.6, gainPeak = 0.16, delay = 0 }) {
  const ctx = initOrResumeAudio();
  if (!ctx || !noiseBuffer) return;
  try {
    const t0 = Math.max(ctx.currentTime + 0.004, ctx.currentTime + delay);
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(60, freqStart), t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(60, freqEnd), t0 + duration);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(gainPeak, t0 + Math.min(0.008, duration * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(t0);
    src.stop(t0 + duration + 0.02);
  } catch (_) {}
}

function playCardThud({ pitchStart = 220, pitchEnd = 75, duration = 0.055, gainPeak = 0.14, delay = 0 }) {
  const ctx = initOrResumeAudio();
  if (!ctx) return;
  try {
    const t0 = Math.max(ctx.currentTime + 0.004, ctx.currentTime + delay);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(pitchStart, t0);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, pitchEnd), t0 + duration);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(gainPeak, t0 + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  } catch (_) {}
}



function playChime({ freq = 587.33, duration = 0.11, type = 'sine', gainPeak = 0.08, delay = 0 }) {
  const ctx = initOrResumeAudio();
  if (!ctx) return;
  try {
    const t0 = Math.max(ctx.currentTime + 0.004, ctx.currentTime + delay);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(gainPeak, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  } catch (_) {}
}

const sfx = {
  slide() {
    playNoiseLayer({ duration: 0.06, freqStart: 2500, freqEnd: 1200, q: 1.8, gainPeak: 0.14, delay: 0 });
  },
  cardDraw() {
    playNoiseLayer({ duration: 0.075, freqStart: 2800, freqEnd: 1050, q: 1.7, gainPeak: 0.16, delay: 0 });
    playCardThud({ pitchStart: 300, pitchEnd: 95, duration: 0.045, gainPeak: 0.09, delay: 0.03 });
  },
  cardSnap() {
    playNoiseLayer({ duration: 0.045, freqStart: 2100, freqEnd: 700, q: 1.5, gainPeak: 0.15, delay: 0 });
    playCardThud({ pitchStart: 230, pitchEnd: 68, duration: 0.055, gainPeak: 0.15, delay: 0.005 });
  },
  foundation() {
    playNoiseLayer({ duration: 0.045, freqStart: 2400, freqEnd: 1100, q: 1.6, gainPeak: 0.12, delay: 0 });
    playChime({ freq: 587.33, duration: 0.09, gainPeak: 0.08, delay: 0.015 });
    playChime({ freq: 880, duration: 0.13, gainPeak: 0.08, delay: 0.07 });
  },
  hint() {
    playChime({ freq: 523.25, duration: 0.08, gainPeak: 0.075, delay: 0 });
    playChime({ freq: 783.99, duration: 0.11, gainPeak: 0.075, delay: 0.065 });
  },
  reward() {
    [523.25, 659.25, 783.99, 1046.5].forEach((n, i) => {
      playChime({ freq: n, duration: 0.12, type: 'triangle', gainPeak: 0.09, delay: i * 0.07 });
    });
  },
  invalid() {
    playCardThud({ pitchStart: 150, pitchEnd: 70, duration: 0.065, gainPeak: 0.1, delay: 0 });
  },
  win() {
    const notes = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98];
    notes.forEach((n, idx) => {
      playNoiseLayer({ duration: 0.05, freqStart: 2500, freqEnd: 1000, q: 1.6, gainPeak: 0.1, delay: idx * 0.08 });
      playChime({ freq: n, duration: 0.18, type: 'triangle', gainPeak: 0.09, delay: idx * 0.08 });
    });
  },
  lose() {
    playChime({ freq: 349.23, duration: 0.15, type: 'triangle', gainPeak: 0.085, delay: 0 });
    playChime({ freq: 311.13, duration: 0.15, type: 'triangle', gainPeak: 0.085, delay: 0.14 });
    playChime({ freq: 261.63, duration: 0.25, type: 'triangle', gainPeak: 0.095, delay: 0.28 });
  }
};

// --- Настройки ---
const SETTINGS_STORAGE_KEY = 'kosynka_pro_settings_v1';
let drawMode = 1;
let currentTheme = 'emerald';
let currentBack = 'blue';

const drawBadgeEl = document.getElementById('draw-badge');
const settingsModal = document.getElementById('settings-modal');
const btnToggleSoundModal = document.getElementById('btn-toggle-sound-modal');

function applyParsedSettings(p) {
  if (!p || typeof p !== 'object') return;
  if (p.drawMode === 1 || p.drawMode === 3) drawMode = p.drawMode;
  if (['emerald', 'ocean', 'burgundy', 'graphite'].includes(p.currentTheme)) currentTheme = p.currentTheme;
  if (['blue', 'gold', 'crimson', 'cyber'].includes(p.currentBack)) currentBack = p.currentBack;
  if (typeof p.soundEnabled === 'boolean') soundEnabled = p.soundEnabled;
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return;
    applyParsedSettings(JSON.parse(raw));
  } catch (_) {}
}

function saveSettings() {
  const payload = {
    drawMode,
    currentTheme,
    currentBack,
    soundEnabled
  };
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(payload));
  } catch (_) {}
  if (platform && typeof platform.storageSet === 'function') {
    platform.storageSet(VK_STORAGE_KEYS.settings, payload);
  }
}

function updateModeBadgeText() {
  if (!drawBadgeEl) return;
  const modeStr = drawMode === 3 ? t('draw3') : t('draw1');
  drawBadgeEl.textContent = isDailyMode ? `${t('dailyTag')} • ${modeStr}` : modeStr;
}

function applySettingsUI() {
  document.body.classList.remove('theme-emerald', 'theme-ocean', 'theme-burgundy', 'theme-graphite');
  document.body.classList.add(`theme-${currentTheme}`);

  document.body.classList.remove('back-blue', 'back-gold', 'back-crimson', 'back-cyber');
  document.body.classList.add(`back-${currentBack}`);

  updateModeBadgeText();

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.drawMode) === drawMode);
  });
  document.querySelectorAll('[data-set-draw]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.setDraw) === drawMode);
  });
  document.querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.setTheme === currentTheme);
  });
  document.querySelectorAll('[data-set-back]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.setBack === currentBack);
  });
  if (btnToggleSoundModal) {
    btnToggleSoundModal.textContent = soundEnabled ? t('soundOn') : t('soundOff');
  }
}

function setDrawMode(mode, restartIfPlaying = false) {
  drawMode = mode === 3 ? 3 : 1;
  saveSettings();
  applySettingsUI();
  sfx.slide();
  if (restartIfPlaying && gameStarted) {
    newGame(true, isDailyMode);
  } else if (gameStarted) {
    render(false);
  }
}

document.addEventListener('click', (e) => {
  const modeBtn = e.target.closest('.mode-btn');
  if (modeBtn && modeBtn.dataset.drawMode) {
    setDrawMode(Number(modeBtn.dataset.drawMode), false);
    return;
  }
  const setDrawBtn = e.target.closest('[data-set-draw]');
  if (setDrawBtn) {
    setDrawMode(Number(setDrawBtn.dataset.setDraw), true);
  }
});

document.querySelectorAll('[data-set-theme]').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentTheme = btn.dataset.setTheme;
    saveSettings();
    applySettingsUI();
    sfx.slide();
  });
});
document.querySelectorAll('[data-set-back]').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentBack = btn.dataset.setBack;
    saveSettings();
    applySettingsUI();
    sfx.cardDraw();
  });
});
document.getElementById('btn-settings')?.addEventListener('click', () => {
  applySettingsUI();
  setModalVisibility(settingsModal, true);
});
document.getElementById('btn-settings-close')?.addEventListener('click', () => {
  setModalVisibility(settingsModal, false);
});
btnToggleSoundModal?.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  if (!soundEnabled && audioCtx && audioCtx.state === 'running') {
    audioCtx.suspend().catch(() => {});
  } else if (soundEnabled && !platform.isPausedBySystem) {
    initOrResumeAudio();
  }
  saveSettings();
  applySettingsUI();
  if (soundEnabled) sfx.hint();
});

// --- Аватарки, профиль, статистика по режимам, ачивки и расклад дня ---
function makeAvatarSvg(bg1, bg2, emoji) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${bg1}"/>
          <stop offset="100%" stop-color="${bg2}"/>
        </linearGradient>
      </defs>
      <rect width="96" height="96" rx="48" fill="url(#g)"/>
      <text x="48" y="54" text-anchor="middle" dominant-baseline="middle" font-size="38">${emoji}</text>
    </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg.trim())}`;
}

const PROFILE_STORAGE_KEY = 'kosynka_pro_player_profile_v2';
const defaultAvatarSrc = makeAvatarSvg('#f59e0b', '#d97706', '😎');

let meProfile = {
  id: 'me',
  name: platform.lang === 'en' ? 'You' : 'Вы',
  avatar: defaultAvatarSrc,
  isMe: true
};

const ACHIEVEMENT_DEFS = [
  { id: 'cardStreak10', icon: '🔥', titleKey: 'achCardStreak10Title', descKey: 'achCardStreak10Desc' },
  { id: 'winStreak3', icon: '👑', titleKey: 'achWinStreak3Title', descKey: 'achWinStreak3Desc' },
  { id: 'dailyDeal', icon: '📅', titleKey: 'achDailyTitle', descKey: 'achDailyDesc' },
  { id: 'draw3Master', icon: '🃏', titleKey: 'achDraw3WinTitle', descKey: 'achDraw3WinDesc' }
];

let playerProfile = {
  wins: 0,
  losses: 0,
  streak: 0,
  bestStreak: 0,
  bestScore: 0,
  bestTimeSec: null,
  totalPlayTimeSec: 0,
  dailyCompletedDate: '',
  modeStats: {
    1: { played: 0, wins: 0 },
    3: { played: 0, wins: 0 }
  },
  achievements: {
    cardStreak10: false,
    winStreak3: false,
    dailyDeal: false,
    draw3Master: false
  }
};

let currentRoundSettled = false;
let currentRoundStarted = false;
let currentRoundMode = 1;
let isDailyMode = false;
let roundElapsedSec = 0;
let roundTimerInterval = null;
let foundationChainCount = 0;
let toastTimeout = null;
let lastUnlockedAchTitle = '';

const myAvatarEl = document.getElementById('my-avatar');
const myNameEl = document.getElementById('my-name');
const timerEl = document.getElementById('timer');
const achToastEl = document.getElementById('achievement-toast');

function getTodayDateKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDateSeed(dateKey = getTodayDateKey()) {
  let hash = 2166136261;
  for (let i = 0; i < dateKey.length; i++) {
    hash ^= dateKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function formatDuration(totalSec) {
  if (totalSec === null || totalSec === undefined || Number.isNaN(Number(totalSec))) {
    return '--:--';
  }
  const sec = Math.max(0, Math.floor(Number(totalSec)));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}`;
}

function isTodayDailyCompleted() {
  return playerProfile.dailyCompletedDate === getTodayDateKey();
}

function normalizePlayerProfile(parsed) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    wins: Math.max(0, Number(p.wins) || 0),
    losses: Math.max(0, Number(p.losses) || 0),
    streak: Math.max(0, Number(p.streak) || 0),
    bestStreak: Math.max(0, Number(p.bestStreak) || 0),
    bestScore: Math.max(0, Number(p.bestScore) || 0),
    bestTimeSec: p.bestTimeSec === null || p.bestTimeSec === undefined
      ? null
      : Math.max(0, Number(p.bestTimeSec) || 0),
    totalPlayTimeSec: Math.max(0, Number(p.totalPlayTimeSec) || 0),
    dailyCompletedDate: typeof p.dailyCompletedDate === 'string' ? p.dailyCompletedDate : '',
    modeStats: {
      1: {
        played: Math.max(0, Number(p.modeStats?.[1]?.played) || 0),
        wins: Math.max(0, Number(p.modeStats?.[1]?.wins) || 0)
      },
      3: {
        played: Math.max(0, Number(p.modeStats?.[3]?.played) || 0),
        wins: Math.max(0, Number(p.modeStats?.[3]?.wins) || 0)
      }
    },
    achievements: {
      cardStreak10: Boolean(p.achievements?.cardStreak10),
      winStreak3: Boolean(p.achievements?.winStreak3),
      dailyDeal: Boolean(p.achievements?.dailyDeal),
      draw3Master: Boolean(p.achievements?.draw3Master)
    }
  };
}

function mergePlayerProfiles(a, b) {
  const today = getTodayDateKey();
  const dailyDone = a.dailyCompletedDate === today || b.dailyCompletedDate === today
    ? today
    : (a.dailyCompletedDate || b.dailyCompletedDate || '');

  const bestTime =
    a.bestTimeSec === null ? b.bestTimeSec :
    b.bestTimeSec === null ? a.bestTimeSec :
    Math.min(a.bestTimeSec, b.bestTimeSec);

  return {
    wins: Math.max(a.wins, b.wins),
    losses: Math.max(a.losses, b.losses),
    streak: Math.max(a.streak, b.streak),
    bestStreak: Math.max(a.bestStreak, b.bestStreak),
    bestScore: Math.max(a.bestScore, b.bestScore),
    bestTimeSec: bestTime,
    totalPlayTimeSec: Math.max(a.totalPlayTimeSec, b.totalPlayTimeSec),
    dailyCompletedDate: dailyDone,
    modeStats: {
      1: {
        played: Math.max(a.modeStats[1].played, b.modeStats[1].played),
        wins: Math.max(a.modeStats[1].wins, b.modeStats[1].wins)
      },
      3: {
        played: Math.max(a.modeStats[3].played, b.modeStats[3].played),
        wins: Math.max(a.modeStats[3].wins, b.modeStats[3].wins)
      }
    },
    achievements: {
      cardStreak10: Boolean(a.achievements.cardStreak10 || b.achievements.cardStreak10),
      winStreak3: Boolean(a.achievements.winStreak3 || b.achievements.winStreak3),
      dailyDeal: Boolean(a.achievements.dailyDeal || b.achievements.dailyDeal),
      draw3Master: Boolean(a.achievements.draw3Master || b.achievements.draw3Master)
    }
  };
}

function loadPlayerProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return;
    playerProfile = normalizePlayerProfile(JSON.parse(raw));
  } catch (_) {}
}

function savePlayerProfile(syncCloud = true) {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(playerProfile));
  } catch (_) {}
  if (syncCloud && platform) {
    if (typeof platform.storageSet === 'function') {
      platform.storageSet(VK_STORAGE_KEYS.profile, playerProfile);
    }
    if (typeof platform.publishMyLeaderboardRecord === 'function') {
      platform.publishMyLeaderboardRecord();
    }
  }
}

function showAchievementToast(def) {
  if (!achToastEl) return;
  const iconEl = document.getElementById('achievement-toast-icon');
  const labelEl = document.getElementById('achievement-toast-label');
  const titleEl = document.getElementById('achievement-toast-title');

  const achTitle = t(def.titleKey);
  lastUnlockedAchTitle = achTitle;

  if (iconEl) iconEl.textContent = def.icon;
  if (labelEl) labelEl.textContent = t('achievementUnlockedLabel');
  if (titleEl) titleEl.textContent = achTitle;

  achToastEl.classList.remove('hidden');
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    achToastEl.classList.add('hidden');
  }, 5500);
}

function unlockAchievement(id) {
  if (playerProfile.achievements[id]) return;
  const def = ACHIEVEMENT_DEFS.find((item) => item.id === id);
  if (!def) return;
  playerProfile.achievements[id] = true;
  savePlayerProfile();
  syncProfileUI();
  sfx.reward();
  showAchievementToast(def);
}

function registerFoundationStreakStep() {
  foundationChainCount += 1;
  if (foundationChainCount >= 10) {
    unlockAchievement('cardStreak10');
  }
}

function resetFoundationStreak() {
  foundationChainCount = 0;
}

function ensureRoundStarted() {
  if (!gameStarted || currentRoundStarted || currentRoundSettled) return;
  currentRoundStarted = true;
  currentRoundMode = drawMode === 3 ? 3 : 1;
  playerProfile.modeStats[currentRoundMode].played += 1;
  savePlayerProfile();
  syncProfileUI();
}

function renderFriendsLeaderboard() {
  const noticeEl = document.getElementById('friends-access-notice');
  const noticeTextEl = document.getElementById('friends-notice-text');
  const listEl = document.getElementById('friends-leaderboard');
  if (!listEl) return;

  const meEntry = {
    id: platform.vkUser?.id || 'me',
    name: platform.vkUser?.name || (platform.lang === 'en' ? 'You' : 'Вы'),
    avatar: platform.vkUser?.avatar || defaultAvatarSrc,
    score: playerProfile.bestScore,
    wins: playerProfile.wins,
    hasRealStats: true,
    isMe: true
  };

  if (noticeEl && noticeTextEl) {
    if (platform.friendsAccessDenied) {
      noticeEl.classList.remove('hidden');
      noticeTextEl.textContent = t('friendsClosedNotice');
    } else if (!platform.vkFriends.length) {
      noticeEl.classList.remove('hidden');
      noticeTextEl.textContent = t('friendsEmptyNotice');
    } else {
      noticeEl.classList.add('hidden');
    }
  }

  const combined = [meEntry, ...platform.vkFriends].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.wins - a.wins;
  });

  listEl.innerHTML = combined.map((item, index) => {
    const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `#${index + 1}`;
    const scoreText = (!item.isMe && !item.hasRealStats)
      ? `${t('friendsRecordLabel')}: —`
      : `${t('friendsRecordLabel')}: ${item.score}`;
    const winsText = (!item.isMe && !item.hasRealStats)
      ? `${t('friendsWinsShort')}: —`
      : `${t('friendsWinsShort')}: ${item.wins}`;
    return `
      <div class="friend-row ${item.isMe ? 'is-me' : ''}">
        <div class="friend-rank">${medal}</div>
        <img class="friend-avatar" src="${item.avatar}" alt="${item.name}" />
        <div class="friend-info">
          <div class="friend-name">${item.name}</div>
          <div class="friend-sub">${winsText}</div>
        </div>
        <div class="friend-score">${scoreText}</div>
      </div>
    `;
  }).join('');
}

const friendsModal = document.getElementById('friends-modal');
document.getElementById('btn-friends')?.addEventListener('click', async () => {
  if (!platform.vkFriends.length) {
    await platform.loadVkFriends(false);
  } else {
    renderFriendsLeaderboard();
  }
  setModalVisibility(friendsModal, true);
  sfx.slide();
});

document.getElementById('btn-friends-close')?.addEventListener('click', () => {
  setModalVisibility(friendsModal, false);
});

document.getElementById('btn-friends-refresh')?.addEventListener('click', async () => {
  await platform.loadVkFriends(true);
  sfx.slide();
});

document.getElementById('btn-friends-grant')?.addEventListener('click', async () => {
  await platform.loadVkFriends(true);
});

document.getElementById('btn-friends-invite')?.addEventListener('click', () => {
  platform.inviteFriend();
});

document.getElementById('btn-ach-repost')?.addEventListener('click', () => {
  const msg = lastUnlockedAchTitle
    ? `Открыл достижение «${lastUnlockedAchTitle}» в Косынке Pro! Рекорд: ${playerProfile.bestScore}.`
    : `Играю в Косынку Pro! Рекорд: ${playerProfile.bestScore}.`;
  platform.shareText(msg);
  achToastEl?.classList.add('hidden');
});

document.getElementById('btn-profile-share')?.addEventListener('click', () => {
  platform.shareText(`Мой рекорд в Косынке Pro — ${playerProfile.bestScore} очков, побед: ${playerProfile.wins}!`);
});

document.getElementById('btn-win-share')?.addEventListener('click', () => {
  platform.shareText(`Собрал расклад в Косынке Pro за ${formatDuration(roundElapsedSec)} (${score} очков)!`);
});

document.getElementById('btn-hint-invite')?.addEventListener('click', () => {
  platform.inviteFriend();
});

document.getElementById('btn-hint-share')?.addEventListener('click', () => {
  platform.shareText(`Играю в Косынку Pro — заходи помериться рекордами!`);
});

// --- Управление стрелками и клавишами как на геймпаде ---
let padTargetCol = 0;

function getSelectableTargets() {
  const targets = [];
  if (waste.length) {
    targets.push({ zone: 'waste' });
  }
  for (let c = 0; c < 7; c++) {
    const col = tableau[c] || [];
    for (let idx = 0; idx < col.length; idx++) {
      if (col[idx].faceUp) {
        targets.push({ zone: 'tableau', col: c, index: idx });
      }
    }
  }
  return targets;
}

function getCurrentPadIndex(targets) {
  if (!targets.length) return -1;
  if (selected) {
    const exact = targets.findIndex((t) =>
      t.zone === selected.zone &&
      (t.zone === 'waste' || (t.col === selected.col && t.index === selected.index))
    );
    if (exact !== -1) return exact;
    if (selected.zone === 'tableau') {
      const sameCol = targets.findIndex((t) => t.zone === 'tableau' && t.col === selected.col);
      if (sameCol !== -1) return sameCol;
    }
  }
  const byCol = targets.findIndex((t) => t.zone === 'tableau' && t.col === padTargetCol);
  return byCol !== -1 ? byCol : 0;
}

function stepPadSelection(dir) {
  const targets = getSelectableTargets();
  if (!targets.length) {
    selected = null;
    render(false);
    return;
  }

  let idx = getCurrentPadIndex(targets);
  if (dir === 'left' || dir === 'right') {
    const delta = dir === 'right' ? 1 : -1;
    idx = (idx + delta + targets.length) % targets.length;
  } else if (dir === 'up' || dir === 'down') {
    const cur = targets[idx];
    if (cur.zone === 'tableau') {
      const inCol = targets
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => t.zone === 'tableau' && t.col === cur.col);
      const pos = inCol.findIndex(({ i }) => i === idx);
      if (inCol.length > 1 && pos !== -1) {
        const nextPos = dir === 'up'
          ? (pos - 1 + inCol.length) % inCol.length
          : (pos + 1) % inCol.length;
        idx = inCol[nextPos].i;
      } else if (waste.length) {
        const wasteIdx = targets.findIndex((t) => t.zone === 'waste');
        if (wasteIdx !== -1) idx = wasteIdx;
      }
    } else if (cur.zone === 'waste') {
      const firstTableau = targets.findIndex((t) => t.zone === 'tableau');
      if (firstTableau !== -1) idx = firstTableau;
    }
  }

  selected = { ...targets[idx] };
  if (selected.zone === 'tableau') {
    padTargetCol = selected.col;
  }
  sfx.slide();
  render(false);
}

function executeSelectedMove() {
  const src = selected || (waste.length ? { zone: 'waste' } : null);
  if (!src) return;

  if (tryAutoFoundation(src)) {
    selected = null;
    return;
  }
  if (trySmartTableauMove(src)) {
    selected = null;
    return;
  }
  triggerInvalidShake(src);
}

window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (!gameStarted || isCelebratingWin || currentRoundSettled || platform.isPausedBySystem || isModalOpen()) {
    return;
  }

  if (e.code === 'ArrowLeft') {
    e.preventDefault();
    stepPadSelection('left');
  } else if (e.code === 'ArrowRight') {
    e.preventDefault();
    stepPadSelection('right');
  } else if (e.code === 'ArrowUp') {
    e.preventDefault();
    stepPadSelection('up');
  } else if (e.code === 'ArrowDown') {
    e.preventDefault();
    stepPadSelection('down');
  } else if (e.code === 'Enter' || e.code === 'KeyM') {
    e.preventDefault();
    executeSelectedMove();
  } else if (e.code === 'Space') {
    e.preventDefault();
    document.getElementById('stock')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  } else if (e.code === 'KeyZ' || e.code === 'Backspace') {
    e.preventDefault();
    undo();
  } else if (e.code === 'KeyH') {
    e.preventDefault();
    showHint();
  } else if (e.code === 'Escape') {
    selected = null;
    render(false);
  }
});

function getActiveAvatar() {
  return platform.vkUser?.avatar || defaultAvatarSrc;
}

function getActivePlayerName() {
  return platform.vkUser?.name || (platform.lang === 'en' ? 'You' : 'Вы');
}

function updateTimerUI() {
  if (timerEl) {
    timerEl.textContent = formatDuration(roundElapsedSec);
  }
}

function startRoundTimer() {
  stopRoundTimer();
  roundTimerInterval = setInterval(() => {
    if (!gameStarted || platform.isPausedBySystem || isCelebratingWin || currentRoundSettled || isModalOpen()) {
      return;
    }
    roundElapsedSec += 1;
    playerProfile.totalPlayTimeSec += 1;
    updateTimerUI();
    if (playerProfile.totalPlayTimeSec % 30 === 0) {
      savePlayerProfile(true);
    }
  }, 1000);
}

function stopRoundTimer() {
  if (roundTimerInterval) {
    clearInterval(roundTimerInterval);
    roundTimerInterval = null;
  }
}

function renderAchievementsList() {
  const listEl = document.getElementById('achievements-list');
  if (!listEl) return;
  listEl.innerHTML = ACHIEVEMENT_DEFS.map((ach) => {
    const unlocked = Boolean(playerProfile.achievements[ach.id]);
    return `
      <div class="achievement-row ${unlocked ? 'unlocked' : 'locked'}">
        <div class="achievement-icon">${ach.icon}</div>
        <div class="achievement-info">
          <div class="achievement-title">${t(ach.titleKey)}</div>
          <div class="achievement-desc">${t(ach.descKey)}</div>
        </div>
        <div class="achievement-badge">${unlocked ? '✓' : '•'}</div>
      </div>
    `;
  }).join('');
}

function syncProfileUI() {
  const activeAvatar = getActiveAvatar();
  const activeName = getActivePlayerName();
  meProfile.name = activeName;
  meProfile.avatar = activeAvatar;

  if (myAvatarEl) myAvatarEl.src = activeAvatar;
  if (myNameEl) myNameEl.textContent = activeName;

  const previewEl = document.getElementById('my-status-preview');
  const profileAvatarEl = document.getElementById('profile-avatar');
  const profileTitleEl = document.getElementById('profile-title');
  const profileDailyBadgeEl = document.getElementById('profile-daily-badge');
  const dailyCheckEl = document.getElementById('daily-check');

  const dailyDone = isTodayDailyCompleted();
  if (dailyCheckEl) {
    dailyCheckEl.classList.toggle('hidden', !dailyDone);
  }

  if (previewEl) {
    previewEl.textContent = platform.lang === 'en'
      ? `Streak: ${playerProfile.streak} • Best: ${playerProfile.bestScore}`
      : `Серия: ${playerProfile.streak} • Рекорд: ${playerProfile.bestScore}`;
  }
  if (profileAvatarEl) profileAvatarEl.src = activeAvatar;
  if (profileTitleEl) profileTitleEl.textContent = activeName;
  if (profileDailyBadgeEl) {
    profileDailyBadgeEl.textContent = dailyDone ? t('dailyDoneText') : t('dailyNotDoneText');
  }

  const m1 = playerProfile.modeStats[1] || { played: 0, wins: 0 };
  const m3 = playerProfile.modeStats[3] || { played: 0, wins: 0 };
  const totalPlayedByModes = m1.played + m3.played;
  const totalWinsByModes = m1.wins + m3.wins;

  const setElText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };

  setElText('mode-all-played', totalPlayedByModes);
  setElText('mode-all-wins', totalWinsByModes);
  setElText('mode-1-played', m1.played);
  setElText('mode-1-wins', m1.wins);
  setElText('mode-3-played', m3.played);
  setElText('mode-3-wins', m3.wins);

 const modeCards = document.querySelectorAll('.mode-stat-card');
  if (modeCards[0]) {
    const mainEl = modeCards[0].querySelector('.mode-card-main');
    const subEl = modeCards[0].querySelector('.mode-card-sub');
    if (mainEl) mainEl.innerHTML = `<span id="mode-all-played">${totalPlayedByModes}</span> ${t('gamesWord')}`;
    if (subEl) subEl.innerHTML = `<span class="mode-wins-label">${t('winsWord')}</span> <b id="mode-all-wins">${totalWinsByModes}</b>`;
  }
  if (modeCards[1]) {
    const mainEl = modeCards[1].querySelector('.mode-card-main');
    const subEl = modeCards[1].querySelector('.mode-card-sub');
    if (mainEl) mainEl.innerHTML = `<span id="mode-1-played">${m1.played}</span> ${t('gamesWord')}`;
    if (subEl) subEl.innerHTML = `<span class="mode-wins-label">${t('winsWord')}</span> <b id="mode-1-wins">${m1.wins}</b>`;
  }
  if (modeCards[2]) {
    const mainEl = modeCards[2].querySelector('.mode-card-main');
    const subEl = modeCards[2].querySelector('.mode-card-sub');
    if (mainEl) mainEl.innerHTML = `<span id="mode-3-played">${m3.played}</span> ${t('gamesWord')}`;
    if (subEl) subEl.innerHTML = `<span class="mode-wins-label">${t('winsWord')}</span> <b id="mode-3-wins">${m3.wins}</b>`;
  }


  const played = playerProfile.wins + playerProfile.losses;
  const winrate = played > 0 ? Math.round((playerProfile.wins / played) * 100) : 0;

  setElText('stat-played', played);
  setElText('stat-wins', playerProfile.wins);
  setElText('stat-losses', playerProfile.losses);
  setElText('stat-winrate', `${winrate}%`);
  setElText('stat-streak', playerProfile.streak);
  setElText('stat-best-streak', playerProfile.bestStreak);
  setElText('stat-best-score', playerProfile.bestScore);
  setElText('stat-best-time', formatDuration(playerProfile.bestTimeSec));
  setElText('stat-total-time', formatDuration(playerProfile.totalPlayTimeSec));

  renderAchievementsList();
}

function recordGameOutcome(outcome) {
  if (currentRoundSettled) return;
  currentRoundSettled = true;
  stopRoundTimer();

  if (!currentRoundStarted) {
    currentRoundStarted = true;
    currentRoundMode = drawMode === 3 ? 3 : 1;
    playerProfile.modeStats[currentRoundMode].played += 1;
  }

  if (outcome === 'win') {
    playerProfile.wins += 1;
    playerProfile.modeStats[currentRoundMode].wins += 1;
    playerProfile.streak += 1;
    if (playerProfile.streak > playerProfile.bestStreak) {
      playerProfile.bestStreak = playerProfile.streak;
    }
    if (playerProfile.bestTimeSec === null || roundElapsedSec < playerProfile.bestTimeSec) {
      playerProfile.bestTimeSec = roundElapsedSec;
    }
    if (playerProfile.streak >= 3) {
      playerProfile.achievements.winStreak3 = true;
    }
    if (currentRoundMode === 3) {
      playerProfile.achievements.draw3Master = true;
    }
    if (isDailyMode) {
      playerProfile.dailyCompletedDate = getTodayDateKey();
      playerProfile.achievements.dailyDeal = true;
    }
  } else if (outcome === 'lose') {
    playerProfile.losses += 1;
    playerProfile.streak = 0;
  }

  if (typeof score === 'number' && score > playerProfile.bestScore) {
    playerProfile.bestScore = score;
  }

  savePlayerProfile(true);
  syncProfileUI();
  renderFriendsLeaderboard();
}

const profileModal = document.getElementById('profile-modal');
document.getElementById('btn-open-profile')?.addEventListener('click', () => {
  syncProfileUI();
  setModalVisibility(profileModal, true);
  sfx.slide();
});

document.getElementById('btn-profile-close')?.addEventListener('click', () => {
  setModalVisibility(profileModal, false);
});

document.getElementById('btn-daily')?.addEventListener('click', () => {
  ensureGameVisible();
  newGame(true, true);
});

// --- Титульное окно приветствия ---
const welcomeScreen = document.getElementById('welcome-screen');
const welcomeCard = document.getElementById('welcome-card');
const appShell = document.getElementById('app-shell');
const slides = Array.from(document.querySelectorAll('#welcome-slides .slide'));
const dots = Array.from(document.querySelectorAll('#welcome-dots .dot'));
const btnNextSlide = document.getElementById('btn-next-slide');
const btnContinue = document.getElementById('btn-continue');

let currentSlide = 0;
let gameStarted = false;

function setSlide(index) {
  if (!slides.length) return;
  currentSlide = ((index % slides.length) + slides.length) % slides.length;
  slides.forEach((s, i) => s.classList.toggle('active', i === currentSlide));
  dots.forEach((d, i) => d.classList.toggle('active', i === currentSlide));
  sfx.slide();
}

dots.forEach((dot) => dot.addEventListener('click', () => setSlide(Number(dot.dataset.slide))));
btnNextSlide?.addEventListener('click', () => setSlide(currentSlide + 1));

let swipeStartX = 0;
let isSwipingWelcome = false;

welcomeCard?.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  isSwipingWelcome = true;
  swipeStartX = e.clientX;
});

window.addEventListener('pointermove', (e) => {
  if (!isSwipingWelcome || !welcomeCard) return;
  const dx = e.clientX - swipeStartX;
  if (Math.abs(dx) < 90) {
    welcomeCard.style.transform = `translateX(${dx * 0.25}px) rotate(${dx * 0.015}deg)`;
  }
});

window.addEventListener('pointerup', (e) => {
  if (!isSwipingWelcome) return;
  isSwipingWelcome = false;
  const dx = e.clientX - swipeStartX;
  if (welcomeCard) welcomeCard.style.transform = '';
  if (dx < -45) setSlide(currentSlide + 1);
  else if (dx > 45) setSlide(currentSlide - 1);
});

let wheelLock = false;
welcomeScreen?.addEventListener('wheel', (e) => {
  if (wheelLock) return;
  if (Math.abs(e.deltaY) > 15 || Math.abs(e.deltaX) > 15) {
    wheelLock = true;
    const dir = (e.deltaY || e.deltaX) > 0 ? 1 : -1;
    setSlide(currentSlide + dir);
    setTimeout(() => { wheelLock = false; }, 240);
  }
}, { passive: true });

function enterGameFromWelcome() {
  if (gameStarted) return;
  gameStarted = true;
  sfx.cardSnap();
  welcomeScreen?.classList.add('leaving');
  appShell?.classList.remove('hidden');
  platform.syncGameplayState();
  startRoundTimer();
  render(true);
  setTimeout(() => {
    welcomeScreen?.classList.add('hidden');
  }, 240);
}

function ensureGameVisible() {
  if (!gameStarted) {
    gameStarted = true;
    welcomeScreen?.classList.add('hidden');
    appShell?.classList.remove('hidden');
    platform.syncGameplayState();
    startRoundTimer();
  }
}

btnContinue?.addEventListener('click', enterGameFromWelcome);

// --- Подсказки и реклама за вознаграждение ---
const INITIAL_HINTS = 3;
const AD_HINTS_BONUS = 3;

let hintsLeft = INITIAL_HINTS;
const hintModal = document.getElementById('hint-modal');

function updateHintsUI() {
  const el = document.getElementById('hints-left');
  if (el) el.textContent = String(hintsLeft);
}

function addHints(amount) {
  hintsLeft += amount;
  updateHintsUI();
  sfx.reward();
}

async function watchAdForHints() {
  const rewarded = await platform.showRewardedAdv();
  setModalVisibility(hintModal, false);
  if (rewarded) {
    addHints(AD_HINTS_BONUS);
    showHint();
  }
}

document.getElementById('btn-hint-ad')?.addEventListener('click', watchAdForHints);
document.getElementById('btn-hint-close')?.addEventListener('click', () => {
  setModalVisibility(hintModal, false);
});

// --- Логика Косынки ---
const SUITS = ['♠', '♥', '♣', '♦'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

let stock = [];
let waste = [];
let foundations = { '♠': [], '♥': [], '♣': [], '♦': [] };
let tableau = [[], [], [], [], [], [], []];
let initialDealSnapshot = null;
let selected = null;
let hint = null;
let invalidShakeSource = null;
let moves = 0;
let score = 0;
let history = [];
let drawnWasteKeys = new Set();
let flippedKeys = new Set();
let placedTableauKeys = new Set();
let foundationLandedSuits = new Set();
let stockReturnAnim = false;
let loseDismissedForState = false;
let isCelebratingWin = false;
let isAutoCompleting = false;
let autoCompleteTimer = null;
let stockCyclesWithoutProgress = 0;
let lastProgressMoveCount = 0;

const movesEl = document.getElementById('moves');
const scoreEl = document.getElementById('score');
const stockEl = document.getElementById('stock');
const wasteEl = document.getElementById('waste');
const btnAutowin = document.getElementById('btn-autowin');
const winModal = document.getElementById('win-modal');
const winText = document.getElementById('win-text');
const loseModal = document.getElementById('lose-modal');
const loseText = document.getElementById('lose-text');
const cascadeLayer = document.getElementById('cascade-layer');

function isRed(suit) { return suit === '♥' || suit === '♦'; }
function clearHint() { hint = null; }

function triggerInvalidShake(source) {
  invalidShakeSource = source ? { ...source } : null;
  sfx.invalid();
  render(false);
  setTimeout(() => {
    invalidShakeSource = null;
    render(false);
  }, 260);
}

function pauseAutoCompleteLoop() {
  if (autoCompleteTimer) {
    clearTimeout(autoCompleteTimer);
    autoCompleteTimer = null;
  }
}

function stopAutoComplete() {
  isAutoCompleting = false;
  pauseAutoCompleteLoop();
}

function hideModals() {
  stopAutoComplete();
  winModal?.classList.add('hidden');
  loseModal?.classList.add('hidden');
  friendsModal?.classList.add('hidden');
  profileModal?.classList.add('hidden');
  settingsModal?.classList.add('hidden');
  hintModal?.classList.add('hidden');
  cascadeLayer?.classList.add('hidden');
  if (cascadeLayer) cascadeLayer.innerHTML = '';
  isCelebratingWin = false;
  platform.syncGameplayState();
}

function saveHistory() {
  history.push(JSON.stringify({
    stock,
    waste,
    foundations,
    tableau,
    moves,
    score,
    foundationChainCount,
    stockCyclesWithoutProgress,
    lastProgressMoveCount
  }));
  if (history.length > 80) history.shift();
  loseDismissedForState = false;
}

function undo() {
  if (!history.length) {
    sfx.invalid();
    return;
  }
  clearHint();
  hideModals();
  const prev = JSON.parse(history.pop());
  stock = prev.stock;
  waste = prev.waste;
  foundations = prev.foundations;
  tableau = prev.tableau;
  moves = prev.moves;
  score = Math.max(0, Number(prev.score) || 0);
  foundationChainCount = Number(prev.foundationChainCount) || 0;
  stockCyclesWithoutProgress = Number(prev.stockCyclesWithoutProgress) || 0;
  lastProgressMoveCount = Number(prev.lastProgressMoveCount) || 0;
  selected = null;
  drawnWasteKeys.clear();
  flippedKeys.clear();
  placedTableauKeys.clear();
  foundationLandedSuits.clear();
  stockReturnAnim = false;
  loseDismissedForState = false;
  platform.syncGameplayState();
  if (gameStarted && !currentRoundSettled && !platform.isPausedBySystem) {
    startRoundTimer();
  }
  sfx.cardDraw();
  render(false);
}

function applyDealState(snap, animateDeal = true) {
  clearHint();
  hideModals();
  currentRoundSettled = false;
  currentRoundStarted = false;
  currentRoundMode = drawMode === 3 ? 3 : 1;
  foundationChainCount = 0;
  stockCyclesWithoutProgress = 0;
  lastProgressMoveCount = 0;
  roundElapsedSec = 0;
  updateTimerUI();
  updateModeBadgeText();

  stock = JSON.parse(JSON.stringify(snap.stock));
  waste = [];
  foundations = { '♠': [], '♥': [], '♣': [], '♦': [] };
  tableau = JSON.parse(JSON.stringify(snap.tableau));
  selected = null;
  moves = 0;
  score = 0;
  history = [];
  drawnWasteKeys.clear();
  flippedKeys.clear();
  placedTableauKeys.clear();
  foundationLandedSuits.clear();
  stockReturnAnim = false;
  loseDismissedForState = false;

  platform.syncGameplayState();
  if (gameStarted && !platform.isPausedBySystem) {
    startRoundTimer();
  }

  if (animateDeal && gameStarted) {
    playNoiseLayer({ duration: 0.12, freqStart: 2300, freqEnd: 950, q: 1.6, gainPeak: 0.14, delay: 0 });
    playCardThud({ pitchStart: 280, pitchEnd: 85, duration: 0.05, gainPeak: 0.1, delay: 0.06 });
  }
  render(animateDeal && gameStarted);
}

function restartCurrentDeal() {
  if (!initialDealSnapshot) {
    newGame(true, isDailyMode);
    return;
  }
  applyDealState(initialDealSnapshot, true);
}

function newGame(animateDeal = true, daily = false) {
  isDailyMode = Boolean(daily);

  const deck = [];
  for (const suit of SUITS) {
    for (let i = 0; i < RANKS.length; i++) {
      deck.push({ suit, rank: RANKS[i], value: i + 1, faceUp: false });
    }
  }

  const rng = isDailyMode ? createSeededRandom(getDateSeed()) : Math.random;
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const freshTableau = [[], [], [], [], [], [], []];
  for (let c = 0; c < 7; c++) {
    for (let r = 0; r <= c; r++) {
      const card = deck.pop();
      if (r === c) card.faceUp = true;
      freshTableau[c].push(card);
    }
  }

  initialDealSnapshot = {
    stock: JSON.parse(JSON.stringify(deck)),
    tableau: JSON.parse(JSON.stringify(freshTableau))
  };

  applyDealState(initialDealSnapshot, animateDeal);
}

function createCardEl(card, isSelected = false, extraClass = '', animDelayMs = 0) {
  const el = document.createElement('div');
  el.className = `card ${card.faceUp ? (isRed(card.suit) ? 'red' : 'black') : 'back'} ${extraClass}`.trim();
  if (isSelected) el.classList.add('selected');
  if (animDelayMs > 0) el.style.animationDelay = `${animDelayMs}ms`;
  if (card.faceUp) {
    el.innerHTML = `
      <div class="card-top">${card.rank}${card.suit}</div>
      <div class="card-center">${card.suit}</div>
    `;
  }
  return el;
}

function animateFlyingCardToSlot(card, fromEl, targetEl) {
  if (!card || !fromEl || !targetEl || !cascadeLayer) return;
  const fromRect = fromEl.getBoundingClientRect();
  const toRect = targetEl.getBoundingClientRect();
  if (!fromRect.width || !toRect.width) return;

  cascadeLayer.classList.remove('hidden');
  const flyEl = createCardEl(card, false, 'flying-card');
  flyEl.style.left = `${fromRect.left}px`;
  flyEl.style.top = `${fromRect.top}px`;
  flyEl.style.width = `${fromRect.width}px`;
  flyEl.style.height = `${fromRect.height}px`;
  cascadeLayer.appendChild(flyEl);

  const dx = toRect.left - fromRect.left;
  const dy = toRect.top - fromRect.top;

  const anim = flyEl.animate(
    [
      { transform: 'translate3d(0, 0, 0) scale(1.03)', opacity: 1 },
      { transform: `translate3d(${dx}px, ${dy}px, 0) scale(1)`, opacity: 0.96 }
    ],
    {
      duration: 210,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'forwards'
    }
  );

  anim.onfinish = () => {
    flyEl.remove();
    if (!cascadeLayer.childElementCount && !isCelebratingWin) {
      cascadeLayer.classList.add('hidden');
    }
  };
}

function canMoveToFoundation(card) {
  const pile = foundations[card.suit];
  if (!pile.length) return card.value === 1;
  return pile[pile.length - 1].value + 1 === card.value;
}

function canMoveToTableau(card, colIndex) {
  const col = tableau[colIndex];
  if (!col.length) return card.value === 13;
  const top = col[col.length - 1];
  if (!top.faceUp) return false;
  return isRed(top.suit) !== isRed(card.suit) && top.value - 1 === card.value;
}

function getLeadCardForSource(source) {
  if (!source) return null;
  if (source.zone === 'waste') {
    return waste.length ? waste[waste.length - 1] : null;
  }
  if (source.zone === 'tableau') {
    const col = tableau[source.col];
    if (!col || source.index < 0 || source.index >= col.length) return null;
    if (!col[source.index].faceUp) return null;
    return col[source.index];
  }
  return null;
}

function isValidDropTargetForSelected(targetZone, targetInfo) {
  const leadCard = getLeadCardForSource(selected);
  if (!leadCard) return false;

  if (targetZone === 'foundation') {
    const isSingleTopCard =
      (selected.zone === 'waste' && waste.length && waste[waste.length - 1] === leadCard) ||
      (selected.zone === 'tableau' && selected.index === tableau[selected.col].length - 1);
    return isSingleTopCard && targetInfo.suit === leadCard.suit && canMoveToFoundation(leadCard);
  }

  if (targetZone === 'tableau') {
    if (selected.zone === 'tableau' && selected.col === targetInfo.col) return false;
    return canMoveToTableau(leadCard, targetInfo.col);
  }

  return false;
}

function revealTopCards() {
  flippedKeys.clear();
  for (let c = 0; c < 7; c++) {
    const col = tableau[c];
    if (col.length && !col[col.length - 1].faceUp) {
      col[col.length - 1].faceUp = true;
      flippedKeys.add(`t-${c}-${col.length - 1}`);
      score += 5;
    }
  }
}

function getFoundationCount() {
  return SUITS.reduce((acc, s) => acc + foundations[s].length, 0);
}

function allTableauCardsFaceUp() {
  for (let c = 0; c < 7; c++) {
    for (const card of tableau[c]) {
      if (!card.faceUp) return false;
    }
  }
  return true;
}

function canAutoCompleteGame() {
  const totalInFoundations = getFoundationCount();
  if (totalInFoundations >= 52) return false;
  const deckEmpty = stock.length === 0 && waste.length === 0;
  return deckEmpty && allTableauCardsFaceUp() && Boolean(findNextFoundationCard());
}

function findNextFoundationCard() {
  if (waste.length) {
    const topWaste = waste[waste.length - 1];
    if (canMoveToFoundation(topWaste)) {
      return { fromWaste: true, card: topWaste };
    }
  }
  for (let c = 0; c < 7; c++) {
    const col = tableau[c];
    if (!col.length) continue;
    const top = col[col.length - 1];
    if (top.faceUp && canMoveToFoundation(top)) {
      return { fromCol: c, card: top };
    }
  }
  return null;
}

function scheduleNextAutoCompleteStep() {
  pauseAutoCompleteLoop();
  if (!isAutoCompleting || isCelebratingWin || platform.isPausedBySystem || isModalOpen()) return;
  autoCompleteTimer = setTimeout(runAutoCompleteStep, 85);
}

function runAutoCompleteStep() {
  if (!isAutoCompleting || isCelebratingWin || platform.isPausedBySystem || isModalOpen()) {
    pauseAutoCompleteLoop();
    return;
  }
  const next = findNextFoundationCard();
  if (!next) {
    stopAutoComplete();
    checkEndStates();
    return;
  }
  if (next.fromWaste) {
    waste.pop();
  } else {
    tableau[next.fromCol].pop();
    revealTopCards();
  }
  foundations[next.card.suit].push(next.card);
  foundationLandedSuits.add(next.card.suit);
  registerFoundationStreakStep();
  moves++;
  lastProgressMoveCount = moves;
  stockCyclesWithoutProgress = 0;
  score += 15;
  sfx.foundation();
  render(false);

  if (getFoundationCount() === 52) {
    stopAutoComplete();
    checkWin();
    return;
  }

  scheduleNextAutoCompleteStep();
}

function startAutoComplete() {
  if (!canAutoCompleteGame() || isAutoCompleting) return;
  ensureRoundStarted();
  isAutoCompleting = true;
  selected = null;
  clearHint();
  runAutoCompleteStep();
}

btnAutowin?.addEventListener('click', startAutoComplete);

function updateWinTextUI() {
  if (!winText) return;
  const timeStr = formatDuration(roundElapsedSec);
  winText.textContent = platform.lang === 'en'
    ? `Moves: ${moves} • Score: ${score} • Time: ${timeStr}`
    : `Ходов: ${moves} • Очков: ${score} • Время: ${timeStr}`;
}

function updateLoseTextUI() {
  if (!loseText) return;
  loseText.textContent = platform.lang === 'en'
    ? `Moves: ${moves} • Score: ${score}. ${t('loseDescFallback')}`
    : `Ходов: ${moves} • Очков: ${score}. Свободных ходов больше нет.`;
}

function showWinBannerNow() {
  recordGameOutcome('win');
  platform.syncGameplayState();
  updateWinTextUI();
  setModalVisibility(winModal, true);
}

function triggerDeckWinSequence() {
  if (isCelebratingWin) return;
  isCelebratingWin = true;
  stopAutoComplete();
  stopRoundTimer();
  platform.syncGameplayState();
  sfx.win();

  if (cascadeLayer) {
    cascadeLayer.innerHTML = '';
    cascadeLayer.classList.remove('hidden');

    const foundationEls = Array.from(document.querySelectorAll('.foundation'));
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const totalCards = 20;
    for (let i = 0; i < totalCards; i++) {
      const suit = SUITS[i % SUITS.length];
      const rank = RANKS[i % RANKS.length];
      const card = { suit, rank, value: (i % 13) + 1, faceUp: true };

      const targetSlot = foundationEls[i % foundationEls.length];
      const rect = targetSlot ? targetSlot.getBoundingClientRect() : { left: vw * 0.65, top: 80, width: 76, height: 110 };

      const cardEl = createCardEl(card, false, 'flying-card');
      cardEl.style.width = `${rect.width}px`;
      cardEl.style.height = `${rect.height}px`;
      cardEl.style.left = `${rect.left}px`;
      cardEl.style.top = `${rect.top}px`;
      cardEl.style.zIndex = String(225 + i);
      cascadeLayer.appendChild(cardEl);

      const delay = i * 35;
      const vx = -240 - Math.random() * 240;
      let vy = -70 - Math.random() * 120;
      let x = rect.left;
      let y = rect.top;
      let rot = 0;
      const vRot = (Math.random() - 0.5) * 9;
      const gravity = 960;

      setTimeout(() => {
        if (!isCelebratingWin || !cardEl.isConnected) return;
        let prevTime = performance.now();
        function step(now) {
          if (!isCelebratingWin || !cardEl.isConnected) return;
          const dt = Math.min((now - prevTime) / 1000, 0.04);
          prevTime = now;
          vy += gravity * dt;
          x += vx * dt;
          y += vy * dt;
          rot += vRot * dt;
          if (y + rect.height > vh - 12) {
            y = vh - 12 - rect.height;
            vy = -Math.abs(vy) * 0.65;
          }
          cardEl.style.transform = `translate3d(${x - rect.left}px, ${y - rect.top}px, 0) rotate(${rot}deg)`;
          if (x + rect.width > -120 && y < vh + 140) {
            requestAnimationFrame(step);
          } else {
            cardEl.remove();
          }
        }
        requestAnimationFrame(step);
      }, delay);
    }
  }

  setTimeout(() => {
    if (cascadeLayer) {
      cascadeLayer.classList.add('hidden');
      cascadeLayer.innerHTML = '';
    }
    showWinBannerNow();
  }, 650);
}

function checkWin() {
  if (getFoundationCount() === 52) {
    triggerDeckWinSequence();
    return true;
  }
  return false;
}

function canCardPlayNow(card, fromCol = null, cardIndex = null) {
  if (!card || !card.faceUp) return false;
  if (canMoveToFoundation(card)) return true;

  for (let target = 0; target < 7; target++) {
    if (fromCol !== null && target === fromCol) continue;
    if (fromCol !== null && cardIndex === 0 && card.value === 13 && tableau[target].length === 0) {
      continue;
    }
    if (canMoveToTableau(card, target)) return true;
  }
  return false;
}

function getReachableDeckCards() {
  const reachable = [];
  if (drawMode === 1) {
    for (const c of stock) reachable.push(c);
    for (let i = 0; i < waste.length - 1; i++) reachable.push(waste[i]);
    return reachable;
  }

  for (let i = stock.length - 1; i >= 0; i -= 3) {
    reachable.push(stock[i]);
  }
  for (let i = 0; i < waste.length - 1; i++) {
    reachable.push(waste[i]);
  }
  return reachable;
}

function hasAnyValidMove() {
  if (waste.length) {
    const topWaste = waste[waste.length - 1];
    if (canCardPlayNow(topWaste)) return true;
  }

  for (let c = 0; c < 7; c++) {
    const col = tableau[c];
    for (let i = 0; i < col.length; i++) {
      if (!col[i].faceUp) continue;
      if (canCardPlayNow(col[i], c, i)) return true;
    }
  }

  if (stockCyclesWithoutProgress >= 1) {
    return false;
  }

  if (stock.length > 0 || waste.length > 1) {
    return true;
  }

  return false;
}

function triggerLoseModal() {
  stopAutoComplete();
  stopRoundTimer();
  recordGameOutcome('lose');
  platform.syncGameplayState();
  sfx.lose();
  updateLoseTextUI();
  setModalVisibility(loseModal, true);
}

function checkEndStates() {
  if (checkWin()) return;
  if (canAutoCompleteGame()) {
    btnAutowin?.classList.remove('hidden');
  } else {
    btnAutowin?.classList.add('hidden');
  }
  if (!loseDismissedForState && !hasAnyValidMove()) {
    triggerLoseModal();
  }
}

function getSourceElement(source) {
  if (!source) return null;
  if (source.zone === 'waste') {
    return wasteEl?.querySelector('.card:last-child') || wasteEl;
  }
  if (source.zone === 'tableau') {
    const colEl = document.querySelector(`.col[data-col="${source.col}"]`);
    const cardsInCol = colEl ? colEl.querySelectorAll('.card') : null;
    if (cardsInCol && cardsInCol[source.index]) {
      return cardsInCol[source.index];
    }
    return colEl;
  }
  return null;
}

function tryAutoFoundation(source) {
  let card = null;
  if (source.zone === 'waste' && waste.length) {
    card = waste[waste.length - 1];
  } else if (source.zone === 'tableau') {
    const col = tableau[source.col];
    if (col && source.index === col.length - 1) card = col[source.index];
  }
  if (!card || !canMoveToFoundation(card)) return false;

  ensureRoundStarted();
  clearHint();
  saveHistory();

  const fromEl = getSourceElement(source);
  const targetSlot = document.querySelector(`.foundation[data-suit="${card.suit}"]`);

  if (source.zone === 'waste') waste.pop();
  else tableau[source.col].pop();

  foundations[card.suit].push(card);
  foundationLandedSuits.add(card.suit);
  registerFoundationStreakStep();
  moves++;
  lastProgressMoveCount = moves;
  stockCyclesWithoutProgress = 0;
  score += 15;
  selected = null;
  revealTopCards();
  sfx.foundation();
  render(false);
  animateFlyingCardToSlot(card, fromEl, targetSlot);
  checkEndStates();
  return true;
}

function trySmartTableauMove(source) {
  const leadCard = getLeadCardForSource(source);
  if (!leadCard) return false;
  const fromCol = source.zone === 'tableau' ? source.col : null;
  const fromIdx = source.zone === 'tableau' ? source.index : null;

  for (let target = 0; target < 7; target++) {
    if (fromCol !== null && target === fromCol) continue;
    if (fromCol !== null && fromIdx === 0 && leadCard.value === 13 && tableau[target].length === 0) {
      continue;
    }
    if (canMoveToTableau(leadCard, target)) {
      return moveSourceToTableau(source, target);
    }
  }
  return false;
}

function moveSourceToTableau(source, targetCol) {
  if (!source) return false;
  if (source.zone === 'waste' && waste.length) {
    const card = waste[waste.length - 1];
    if (canMoveToTableau(card, targetCol)) {
      ensureRoundStarted();
      clearHint();
      saveHistory();
      const fromEl = getSourceElement(source);
      const targetColEl = document.querySelector(`.col[data-col="${targetCol}"]`);

      const movedCard = waste.pop();
      tableau[targetCol].push(movedCard);
      placedTableauKeys.add(`t-${targetCol}-${tableau[targetCol].length - 1}`);
      resetFoundationStreak();
      moves++;
      lastProgressMoveCount = moves;
      stockCyclesWithoutProgress = 0;
      score += 5;
      selected = null;
      sfx.cardSnap();
      render(false);
      animateFlyingCardToSlot(movedCard, fromEl, targetColEl);
      checkEndStates();
      return true;
    }
  } else if (source.zone === 'tableau' && source.col !== targetCol) {
    const movingCards = tableau[source.col].slice(source.index);
    if (movingCards.length && canMoveToTableau(movingCards[0], targetCol)) {
      ensureRoundStarted();
      clearHint();
      saveHistory();
      const fromEl = getSourceElement(source);
      const targetColEl = document.querySelector(`.col[data-col="${targetCol}"]`);

      tableau[source.col].splice(source.index);
      const startIdx = tableau[targetCol].length;
      tableau[targetCol].push(...movingCards);
      for (let i = 0; i < movingCards.length; i++) {
        placedTableauKeys.add(`t-${targetCol}-${startIdx + i}`);
      }
      resetFoundationStreak();
      moves++;
      lastProgressMoveCount = moves;
      stockCyclesWithoutProgress = 0;
      score += 5;
      selected = null;
      revealTopCards();
      sfx.cardSnap();
      render(false);
      animateFlyingCardToSlot(movingCards[0], fromEl, targetColEl);
      checkEndStates();
      return true;
    }
  }
  return false;
}

// --- Подсказки ---
function findBestHint() {
  if (waste.length) {
    const topWaste = waste[waste.length - 1];
    if (canMoveToFoundation(topWaste)) {
      return { from: { zone: 'waste' }, to: { zone: 'foundation', suit: topWaste.suit } };
    }
  }

  for (let c = 0; c < 7; c++) {
    const col = tableau[c];
    if (!col.length) continue;
    const top = col[col.length - 1];
    if (top.faceUp && canMoveToFoundation(top)) {
      return {
        from: { zone: 'tableau', col: c, index: col.length - 1 },
        to: { zone: 'foundation', suit: top.suit }
      };
    }
  }

  for (let c = 0; c < 7; c++) {
    const col = tableau[c];
    const firstFaceUp = col.findIndex((card) => card.faceUp);
    if (firstFaceUp === -1) continue;
    const leadCard = col[firstFaceUp];
    const hasHiddenBelow = firstFaceUp > 0;
    for (let target = 0; target < 7; target++) {
      if (target === c) continue;
      if (leadCard.value === 13 && !hasHiddenBelow && tableau[target].length === 0) continue;
      if (canMoveToTableau(leadCard, target)) {
        return {
          from: { zone: 'tableau', col: c, index: firstFaceUp },
          to: { zone: 'tableau', col: target }
        };
      }
    }
  }

  if (waste.length) {
    const topWaste = waste[waste.length - 1];
    for (let target = 0; target < 7; target++) {
      if (canMoveToTableau(topWaste, target)) {
        return { from: { zone: 'waste' }, to: { zone: 'tableau', col: target } };
      }
    }
  }

  const deckCards = getReachableDeckCards();
  const hasDeckMove = deckCards.some((card) => {
    const probe = { ...card, faceUp: true };
    if (canMoveToFoundation(probe)) return true;
    return [0, 1, 2, 3, 4, 5, 6].some((target) => canMoveToTableau(probe, target));
  });

  if (stock.length > 0 && hasDeckMove) {
    return { from: { zone: 'stock' }, to: { zone: 'stock' } };
  }

  if ((stock.length > 0 || waste.length > 0) && stockCyclesWithoutProgress < 1) {
    return { from: { zone: 'stock' }, to: { zone: 'stock' } };
  }

  return null;
}

function showHint() {
  if (hintsLeft <= 0) {
    sfx.invalid();
    setModalVisibility(hintModal, true);
    return;
  }
  const found = findBestHint();
  if (!found) {
    sfx.invalid();
    checkEndStates();
    return;
  }
  hintsLeft -= 1;
  updateHintsUI();
  hint = found;
  selected = null;
  sfx.hint();
  render(false);
}

// --- Перетаскивание карт, клик и двойной клик/тап ---
let dragState = null;
let lastTapInfo = null;

function isSameSource(a, b) {
  if (!a || !b) return false;
  return a.zone === b.zone && a.col === b.col && a.index === b.index;
}

function startDrag(e, source, anchorEl) {
  if (isAutoCompleting || isCelebratingWin || currentRoundSettled || platform.isPausedBySystem || isModalOpen()) return;
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();

  const rect = anchorEl.getBoundingClientRect();
  const cardsToDrag = source.zone === 'waste'
    ? [waste[waste.length - 1]]
    : tableau[source.col].slice(source.index);

  if (!cardsToDrag.length || !cardsToDrag[0]) return;

  dragState = {
    source,
    startX: e.clientX,
    startY: e.clientY,
    offsetX: e.clientX - rect.left,
    offsetY: e.clientY - rect.top,
    width: rect.width,
    moved: false,
    ghost: null,
    cards: cardsToDrag
  };
}

window.addEventListener('pointermove', (e) => {
  if (!dragState) return;
  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;

  if (!dragState.moved && Math.hypot(dx, dy) > 5) {
    dragState.moved = true;
    clearHint();
    sfx.slide();

    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.style.width = `${dragState.width}px`;

    const cardStepY = Math.max(18, Math.min(25, Math.round(dragState.width * 0.28)));
    dragState.cards.forEach((card, i) => {
      const cEl = createCardEl(card, true);
      cEl.style.top = `${i * cardStepY}px`;
      cEl.style.left = '0';
      ghost.appendChild(cEl);
    });

    document.body.appendChild(ghost);
    dragState.ghost = ghost;
    selected = dragState.source;
    render(false);
  }

  if (dragState.moved && dragState.ghost) {
    dragState.ghost.style.left = `${e.clientX - dragState.offsetX}px`;
    dragState.ghost.style.top = `${e.clientY - dragState.offsetY}px`;
  }
});

window.addEventListener('pointerup', (e) => {
  if (!dragState) return;
  const current = dragState;
  dragState = null;

  if (current.ghost) current.ghost.remove();

  if (!current.moved) {
    handleCardClick(current.source);
    return;
  }

  const dropTarget = document.elementFromPoint(e.clientX, e.clientY);
  let dropped = false;

  if (dropTarget) {
    const foundationEl = dropTarget.closest('.foundation');
    const colEl = dropTarget.closest('.col');

    if (foundationEl && current.cards.length === 1) {
      const targetSuit = foundationEl.dataset.suit;
      if (current.cards[0].suit === targetSuit) {
        dropped = tryAutoFoundation(current.source);
      }
    } else if (colEl) {
      const targetCol = Number(colEl.dataset.col);
      dropped = moveSourceToTableau(current.source, targetCol);
    }
  }

  if (!dropped) {
    selected = null;
    triggerInvalidShake(current.source);
  }
});

function handleCardClick(source) {
  if (isAutoCompleting || isCelebratingWin || currentRoundSettled) return;
  const now = performance.now();
  const isDoubleTap =
    lastTapInfo &&
    isSameSource(lastTapInfo.source, source) &&
    now - lastTapInfo.time < 300;

  if (isDoubleTap) {
    lastTapInfo = null;
    selected = source;
    if (tryAutoFoundation(source) || trySmartTableauMove(source)) {
      return;
    }
    selected = null;
    triggerInvalidShake(source);
    return;
  }

  lastTapInfo = { source, time: now };

  if (!selected) {
    selected = source;
    sfx.slide();
    render(false);
    return;
  }

  if (isSameSource(selected, source)) {
    if (tryAutoFoundation(selected) || trySmartTableauMove(selected)) {
      lastTapInfo = null;
      return;
    }
    selected = null;
    triggerInvalidShake(source);
    return;
  }

  if (source.zone === 'tableau' && moveSourceToTableau(selected, source.col)) {
    lastTapInfo = null;
    return;
  }

  selected = source;
  sfx.slide();
  render(false);
}

stockEl?.addEventListener('click', () => {
  if (isAutoCompleting || isCelebratingWin || currentRoundSettled) return;
  ensureRoundStarted();
  clearHint();
  selected = null;
  lastTapInfo = null;
  drawnWasteKeys.clear();
  stockReturnAnim = false;

  if (stock.length) {
    saveHistory();
    const count = Math.min(drawMode, stock.length);
    for (let i = 0; i < count; i++) {
      const card = stock.pop();
      card.faceUp = true;
      waste.push(card);
      drawnWasteKeys.add(`w-${waste.length - 1}`);
    }
    moves++;
    sfx.cardDraw();
  } else if (waste.length) {
    saveHistory();
    while (waste.length) {
      const c = waste.pop();
      c.faceUp = false;
      stock.push(c);
    }
    if (moves === lastProgressMoveCount) {
      stockCyclesWithoutProgress += 1;
    } else {
      lastProgressMoveCount = moves;
      stockCyclesWithoutProgress = 1;
    }
    stockReturnAnim = true;
    moves++;
    sfx.cardDraw();
  }

  render(false);
  checkEndStates();
});

document.querySelectorAll('.foundation').forEach((slot) => {
  slot.addEventListener('click', () => {
    if (!selected || isAutoCompleting || isCelebratingWin || currentRoundSettled) return;
    if (!tryAutoFoundation(selected)) {
      const prevSrc = selected;
      selected = null;
      triggerInvalidShake(prevSrc);
    }
  });
});

document.querySelectorAll('.col').forEach((colEl) => {
  colEl.addEventListener('click', (e) => {
    if (e.target !== colEl || !selected || isAutoCompleting || isCelebratingWin || currentRoundSettled) return;
    const targetCol = Number(colEl.dataset.col);
    if (!moveSourceToTableau(selected, targetCol)) {
      const prevSrc = selected;
      selected = null;
      triggerInvalidShake(prevSrc);
    }
  });
});

function isHintSource(zone, col = null, index = null) {
  if (!hint || !hint.from) return false;
  if (hint.from.zone !== zone) return false;
  if (zone === 'tableau') {
    return hint.from.col === col && index >= hint.from.index;
  }
  return true;
}

function isShakingCard(zone, col = null, index = null) {
  if (!invalidShakeSource) return false;
  if (invalidShakeSource.zone !== zone) return false;
  if (zone === 'waste') return true;
  if (zone === 'tableau') {
    return invalidShakeSource.col === col && index >= invalidShakeSource.index;
  }
  return false;
}

function getCardOffsets(colCards) {
  const isCompactViewport = window.innerWidth <= 600;
  const faceUpStep = isCompactViewport ? 20 : 25;
  const faceDownStep = isCompactViewport ? 10 : 13;
  const boardEl = document.getElementById('board');
  const topRowHeight = document.querySelector('.top-row')?.getBoundingClientRect().height || 100;
  const availColHeight = boardEl ? Math.max(160, boardEl.clientHeight - topRowHeight - 24) : 420;
  const cardHeight = document.querySelector('.slot')?.getBoundingClientRect().height || 80;

  let totalRaw = 0;
  for (let i = 0; i < colCards.length - 1; i++) {
    totalRaw += colCards[i].faceUp ? faceUpStep : faceDownStep;
  }
  const maxStackSpread = Math.max(60, availColHeight - cardHeight - 8);
  const scale = totalRaw > maxStackSpread && totalRaw > 0 ? maxStackSpread / totalRaw : 1;

  const offsets = [];
  let acc = 0;
  for (let i = 0; i < colCards.length; i++) {
    offsets.push(Math.round(acc));
    if (i < colCards.length - 1) {
      acc += (colCards[i].faceUp ? faceUpStep : faceDownStep) * scale;
    }
  }
  return {
    offsets,
    totalHeight: Math.max(140, Math.round(acc + cardHeight + 8))
  };
}

function render(animateInitial = false) {
  if (movesEl) movesEl.textContent = String(moves);
  if (scoreEl) scoreEl.textContent = String(score);
  updateHintsUI();
  updateModeBadgeText();
  btnAutowin?.classList.toggle('hidden', !canAutoCompleteGame());

  if (stockEl) {
    stockEl.innerHTML = '';
    stockEl.classList.toggle('hint-source', isHintSource('stock'));
    if (stock.length) {
      const extraClass = [
        animateInitial ? 'anim-initial' : '',
        stockReturnAnim ? 'anim-stock-return' : ''
      ].filter(Boolean).join(' ');
      const back = createCardEl({ faceUp: false }, false, extraClass);
      back.style.position = 'static';
      stockEl.appendChild(back);
    } else {
      stockEl.textContent = '↻';
    }
  }

  if (wasteEl) {
    wasteEl.innerHTML = '';
    if (waste.length) {
      const visibleCount = drawMode === 3 ? Math.min(3, waste.length) : 1;
      const startIdx = waste.length - visibleCount;
      const wasteStepX = window.innerWidth <= 600 ? 12 : 16;

      for (let i = startIdx; i < waste.length; i++) {
        const card = waste[i];
        const isTop = i === waste.length - 1;
        const offsetStep = i - startIdx;
        const isSel = isTop && selected && selected.zone === 'waste';
        const isBeingDragged = isTop && dragState && dragState.moved && dragState.source.zone === 'waste';

        const classes = [];
        let delayMs = 0;

        if (drawnWasteKeys.has(`w-${i}`)) {
          classes.push('anim-draw-out');
          delayMs = offsetStep * 50;
        }
        if (isTop && isHintSource('waste')) {
          classes.push('hint-source');
        }
        if (isTop && isShakingCard('waste')) {
          classes.push('shake-invalid');
        }

        const cardEl = createCardEl(card, isSel, classes.join(' '), delayMs);
        cardEl.style.left = `${offsetStep * (drawMode === 3 ? wasteStepX : 0)}px`;
        cardEl.style.top = '0px';
        cardEl.style.zIndex = String(i + 1);
        if (isBeingDragged) cardEl.style.opacity = '0.35';

        if (isTop) {
          const srcObj = { zone: 'waste' };
          cardEl.addEventListener('pointerdown', (e) => startDrag(e, srcObj, cardEl));
        } else {
          cardEl.style.cursor = 'default';
        }

        wasteEl.appendChild(cardEl);
      }
    }
  }

  document.querySelectorAll('.foundation').forEach((slot) => {
    const suit = slot.dataset.suit;
    slot.innerHTML = '';
    const isHintTarget = hint && hint.to && hint.to.zone === 'foundation' && hint.to.suit === suit;
    const isDropTarget = isValidDropTargetForSelected('foundation', { suit });
    slot.classList.toggle('hint-target', Boolean(isHintTarget));
    slot.classList.toggle('drop-target-hint', Boolean(isDropTarget));

    if (foundationLandedSuits.has(suit)) {
      slot.classList.remove('land-pop');
      void slot.offsetWidth;
      slot.classList.add('land-pop');
    }

    const pile = foundations[suit];
    if (pile.length) {
      const extraClass = foundationLandedSuits.has(suit) ? 'anim-foundation-land' : '';
      const cardEl = createCardEl(pile[pile.length - 1], false, extraClass);
      cardEl.style.position = 'static';
      slot.appendChild(cardEl);
    } else {
      slot.textContent = suit;
    }
  });

  document.querySelectorAll('.col').forEach((colEl) => {
    const c = Number(colEl.dataset.col);
    colEl.innerHTML = '';
    const isHintTarget = hint && hint.to && hint.to.zone === 'tableau' && hint.to.col === c;
    const isDropTarget = isValidDropTargetForSelected('tableau', { col: c });
    colEl.classList.toggle('hint-target', Boolean(isHintTarget));
    colEl.classList.toggle('drop-target-hint', Boolean(isDropTarget));

    const { offsets, totalHeight } = getCardOffsets(tableau[c]);
    colEl.style.minHeight = `${totalHeight}px`;

    tableau[c].forEach((card, idx) => {
      const isSel = selected && selected.zone === 'tableau' && selected.col === c && idx >= selected.index;
      const isBeingDragged =
        dragState &&
        dragState.moved &&
        dragState.source.zone === 'tableau' &&
        dragState.source.col === c &&
        idx >= dragState.source.index;

      const classes = [];
      let delayMs = 0;

      if (animateInitial) {
        classes.push('anim-initial');
        delayMs = (c * 25) + (idx * 18);
      } else if (flippedKeys.has(`t-${c}-${idx}`)) {
        classes.push('anim-flip');
      } else if (placedTableauKeys.has(`t-${c}-${idx}`)) {
        classes.push('anim-tableau-land');
      }

      if (isHintSource('tableau', c, idx)) classes.push('hint-source');
      if (isShakingCard('tableau', c, idx)) classes.push('shake-invalid');

      const cardEl = createCardEl(card, isSel, classes.join(' '), delayMs);
      cardEl.style.top = `${offsets[idx]}px`;
      cardEl.style.zIndex = idx + 1;
      if (isBeingDragged) cardEl.style.opacity = '0.35';

      if (card.faceUp) {
        const srcObj = { zone: 'tableau', col: c, index: idx };
        cardEl.addEventListener('pointerdown', (e) =>
          startDrag(e, srcObj, cardEl)
        );
      }
      colEl.appendChild(cardEl);
    });
  });

  drawnWasteKeys.clear();
  flippedKeys.clear();
  placedTableauKeys.clear();
  foundationLandedSuits.clear();
  stockReturnAnim = false;
}

window.addEventListener('resize', () => {
  if (gameStarted) {
    render(false);
  }
}, { passive: true });

// --- Кнопки управления ---
document.getElementById('btn-hint')?.addEventListener('click', showHint);
document.getElementById('btn-new')?.addEventListener('click', () => newGame(true, false));
document.getElementById('btn-restart-deal')?.addEventListener('click', restartCurrentDeal);
document.getElementById('btn-win-new')?.addEventListener('click', () => newGame(true, isDailyMode));
document.getElementById('btn-lose-new')?.addEventListener('click', () => newGame(true, isDailyMode));
document.getElementById('btn-lose-restart')?.addEventListener('click', restartCurrentDeal);
document.getElementById('btn-lose-undo')?.addEventListener('click', undo);
document.getElementById('btn-lose-close')?.addEventListener('click', () => {
  loseDismissedForState = true;
  setModalVisibility(loseModal, false);
  if (gameStarted && !currentRoundSettled && !platform.isPausedBySystem) {
    startRoundTimer();
  }
});
document.getElementById('btn-undo')?.addEventListener('click', undo);

// --- Старт ---
loadSettings();
loadPlayerProfile();
applySettingsUI();
syncProfileUI();
renderFriendsLeaderboard();
updateTimerUI();
newGame(false, false);

platform.init().finally(() => {
  platform.markReady();
});
