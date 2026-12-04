/**
 * 全局配置：只放「会随环境变化」的东西。
 * 想从本地模拟存档切到 Supabase，只改这里 + 在 README 里跑一次建表 SQL 即可。
 */
export const CONFIG = {
  app: {
    name: 'ELTS ARENA',
    domain: 'eltsexam.com',
    version: '3.0.0',
  },

  storage: {
    /** 'local' = 浏览器模拟云（零配置） | 'supabase' = 真云端 */
    mode: 'supabase',
    keyPrefix: 'elts.fps.v1',

    supabase: {
      url: 'https://yoedqfogztkpumflejbb.supabase.co',
      anonKey: 'sb_publishable__ZIYARsqHRZRJW5Lk9sF4Q_kl3BFYDk', // publishable key，可公开
      table: 'profiles',
    },
  },

  /** 玩家数值，集中在一处方便调手感 */
  player: {
    radius: 0.36,
    heightStand: 1.8,
    eyeOffset: 0.12,

    walkSpeed: 5.2,
    sprintSpeed: 7.5,
    groundAccel: 13.0,   // 指数逼近系数，越大越"贴手"
    airAccel: 2.6,
    groundFriction: 11.0,

    gravity: 22.0,
    jumpSpeed: 7.9,
    terminalVelocity: -42,
    stepHeight: 0.46,

    coyoteTime: 0.1,
    jumpBuffer: 0.12,
    mouseBaseSensitivity: 0.0022,
    /** 拖拽视角的灵敏度校准：拖拽 1:1 像素略嫌慢，同距离给更大转角 */
    dragSensMul: 1.25,
    fov: 78,
    maxHp: 100,            // Stage 5：玩家血量（与敌人同为 100）

    /** Stage 3：战术动作（蹲 / 滑铲 / 翻越），数值集中在这里方便调手感 */
    tactical: {
      heightCrouch: 1.15,     // 蹲姿碰撞体高度
      speedCrouchMul: 0.52,   // 蹲姿移速倍率
      stanceLerp: 11,         // 眼高过渡速率（越大越快蹲下去）

      // 滑铲：冲刺中按蹲触发
      slideMinSpeed: 5.6,     // 低于这个速度不触发（避免走路蹭出滑铲）
      slideBoost: 1.35,       // 起步速度 = 当前速度 × boost
      slideMaxSpeed: 10.2,    // 起步速度上限
      slideDuration: 0.95,    // 最长滑行时间
      slideEndSpeed: 3.6,     // 减速到这个值以下自动收滑铲
      slideFriction: 1.55,    // 滑行期额外摩擦（指数衰减系数；越小滑得越远）
      slideSteerRate: 3.2,    // 滑行期的转向修正强度（低 = 方向基本锁定）
      slideFovKick: 7,        // 滑铲 FOV 扩张（速度感）
      slideRoll: 0.085,       // 滑铲相机侧倾（弧度）

      // 翻越（mantle）：v0.12.40 改为「双击跳跃」主动触发，不再自动爬
      mantleDoubleTapWindow: 0.45, // 双击跳跃的判定窗口（秒）：两次 jump 按下间隔小于此值即视为双击
      mantleMaxHeight: 1.45,  // 可翻越的最大沿高（相对脚底）
      mantleMinHeight: 0.50,  // 低于此高度交给 0.46m 台阶逻辑，不走翻越
      mantleDuration: 0.35,   // 翻越锁输入时长
      mantleForward: 0.55,    // 上顶后向前探出的距离
      mantleProbeDist: 1.15,  // 前向探测距离
      mantleProbeHeights: [0.25, 0.70, 1.12], // 3 道前向探测射线高度
      mantleMinSpeed: 0.35,    // 水平速度低于此不触发（贴墙蹭跳不翻）
      mantleCooldown: 0.45,   // 连续翻越间隔
    },
  },

  /**
   * Stage 5 第一步：敌人 AI + 波次（PvE）
   * ------------------------------------------------------------------
   * 数值原则：敌人与玩家同为 100 血、同一把 VK-47（伤害 34 / 爆头×3）。
   * 但敌人命中率刻意压低 + 射击有间隔 + 首发瞄准预警，给玩家反应时间。
   * 移动完全用「点对点平移 + 射线视线」，不做 NavMesh（避免卡墙角/穿模）。
   */
  enemy: {
    maxHp: 100,
    radius: 0.34,
    heightStand: 1.72,

    sightRange: 46,        // 超过这个距离看不见玩家
    fovCos: -0.35,         // 视野锥：cos(110°)≈-0.34，超过 ±110° 视为背后
    alertDelay: 0.20,      // v2.1.1：0.32→0.20，发现玩家立即进入交战（智商增强）
    loseSightTime: 4.0,    // 丢失视界后多久退回巡逻

    // 巡逻：在出生点附近随机点间平移（与玩家步行同速 5.2，旧版 1.9 太慢）
    patrolSpeed: 5.2,
    patrolRadius: 15,      // 巡逻活动半径（围绕出生点）
    patrolPickMin: 0.8,    // 到点判定距离

    // 交战：追击/找掩体（介于走跑之间，不比玩家冲刺 7.5 快）
    engageSpeed: 6.9,      // v2.1.1：6.4→6.9，转移更快
    coverSearchRange: 13,  // 在玩家周围这个半径内找掩体
    coverRepathTime: 2.6,  // 掩体失效后重新找的时间
    keepDistance: 10,      // 与玩家保持的理想交战距离

    // 射击（基础伤害与玩家 VK-47 一致 = 34，但节奏更慢、精度更差，
    //        且对玩家不启用爆头×3 秒杀 —— 保证"给玩家反应时间"）
    fireInterval: 1.0,     // v2.1.1：1.2→1.0，压迫感更足
    firstShotDelay: 0.50,  // v2.1.1：0.8→0.5，反应更快（智商增强）
    aimErrorDeg: 2.4,      // v2.1.1：3.4→2.4，预瞄精度提高（智商增强）
    aimErrorMove: 1.2,     // v2.1.1：1.7→1.2，走位仍有效但更容易被咬住
    maxRange: 42,          // 有效射击距离
    damage: 34,            // 与 WEAPON_DATA.vk47.damage 一致
    headMultiplier: 3.0,   // 与玩家一致（敌人也有爆头判定，但很难打中）
    hitFlashTime: 0.22,    // 受击变红闪烁时长
    hitStaggerTime: 0.14,  // 受击硬直（短暂停止移动/射击）
    fallTime: 0.42,        // 倒下动画时长
    respawnCleanup: 0.9,   // 倒下后多久从场景移除
    bodyPartHeadRatio: 0.8,// 击中点 Y 超过身高 80% = 爆头（需求指定）

    /**
     * v0.12.30：大厅「AI 难度」不再是摆设。
     * 倍率分别作用在 瞄准误差 / 反应时间 / 射击间隔 / 伤害 上，
     * 标准档 = 1.0（即上面的新基线），新兵更松、老兵更狠。
     */
    difficulty: {
      easy:   { label: '新兵', aimMul: 1.55, reactMul: 1.35, fireMul: 1.30, dmgMul: 0.80 },
      normal: { label: '标准', aimMul: 1.00, reactMul: 1.00, fireMul: 1.00, dmgMul: 1.00 },
      hard:   { label: '老兵', aimMul: 0.62, reactMul: 0.68, fireMul: 0.84, dmgMul: 1.12 },
    },
  },

  wave: {
    counts: [3, 5, 8],     // 每波敌人数；超过数组长度后沿用最后一项并逐波 +1
    intermission: 3.0,     // 波间休整（秒）
    spawnStagger: 0.35,    // 同波敌人的出场间隔（避免瞬间全刷出来）
    spawnMinDist: 20,      // 出生点距玩家的最小距离（不在脸上刷）
    spawnMaxDist: 42,
    hpPerWave: 0,          // 每波额外血量（递增难度的可选旋钮，默认 0 = 只靠数量）
    aimBonusPerWave: 0.35, // 每波瞄准误差收紧（度），让后期更准
    rewardPerWave: 10,     // 每波通关额外金币
    prepTime: 10,          // 闯关开局准备时间（秒）：期间不刷敌人，可按 B 开背包调装备
  },

  /** 脱战回血（CODM 式呼吸回血）：5 秒不受攻击后按 20/s 回复，直至满血 */
  regen: {
    delay: 5.0,
    rate: 20,
  },

  /** 摔落伤害：从高处（如二楼窗户）跳下时的落地伤害 */
  fallDamage: {
    safeHeight: 2.5,    // 低于此高度差不受伤（矮墙/台阶自由跳，二楼跳下才计入）
    perMeter: 16,       // 超出安全高度每米伤害（二楼窗跳下 ≈ 3.9m → 约 22 血）
    maxHpFactor: 1.5,   // 单次摔落伤害上限 = maxHp * 该系数（保底不秒杀）
    sound: true,
  },

  /** 波次 AI / TDM 人机：脱战 5 秒且安全（在掩体后）时自动回血 */
  aiRegen: {
    delay: 5.0,
    rate: 18,
    safeCheckCover: true,   // 需处于掩体后 / 丢失视线才算"安全"
  },

  /**
   * Stage 8：受击反馈（参考使命召唤手游 CODM）
   * ------------------------------------------------------------------
   * 核心：血量越低，受击音越响、红屏越强，并叠加心跳/耳鸣压迫感，
   * 让玩家在激战中也能"听"出自己快死了。所有量都是数据，方便调手感。
   *   intensity = 1 - hp/maxHp（满血 0，空血 1）
   */
  hitFeedback: {
    // 受击闷击音：vol = base + gain * intensity^curve
    volBase: 0.20,        // 满血受击音量
    volGain: 0.42,        // 濒死时额外叠加（最高 ≈0.62，经 master 0.42 缩放）
    curve: 1.5,           // >1：音量涨幅集中在低血段，越接近死亡越突兀
    alertBase: 0.06,      // 高频警觉音（满血）
    alertGain: 0.15,      // 高频警觉音（濒死）
    // 屏幕红边：strength = base + gain * intensity（爆头再乘 headshotMul）
    flashBase: 0.50,
    flashGain: 0.45,
    headshotFlashMul: 1.5,
    // 低血心跳：血量低于 triggerRatio 后按节奏响，越危险越快越响
    heartbeat: {
      triggerRatio: 0.3,  // v0.12.20：血量低于 30% 开始心跳（原 40%）
      volBase: 0.15,
      volGain: 0.30,      // 血量越低越响
      intervalMax: 1.0,   // 刚进危险区，1.0s 一次
      intervalMin: 0.42,  // 濒死 0.42s 一次（越快）
    },
    // 濒死耳鸣：血量低于 15% 叠加一圈高频细鸣
    tinnitus: {
      triggerRatio: 0.15,
      vol: 0.05,
      interval: 1.6,
    },
    // 受击镜头抖动（Hit Flinch）：被子弹命中时相机剧烈抖动 + 向受击方向偏转上抬
    // v0.12.20：按玩家反馈整体削弱到原强度的 80%（抖动/偏转/上抬全部 ×0.8）
    flinch: {
      shakeAmp: 0.044,      // 抖动基础幅度（原 0.055 ×0.8）
      shakeFreq: 34,        // 抖动频率（Hz 感，不变）
      duration: 0.38,       // 抖动衰减时长（秒，不变）
      yawKick: 0.128,       // 朝来袭方向最大偏转（原 0.16 ×0.8）
      pitchKick: 0.104,     // 受击上抬最大角度（原 0.13 ×0.8）
      headshotMul: 1.55,    // 爆头抖动加强系数（不变）
      crosshairBloom: 22,   // 受击瞬间准星额外扩散（不变）
      bloomDecay: 3.2,      // 扩散衰减速率（不变）
    },
    // 受击方向指示器：围绕准星的红色弧形，1 秒淡出
    direction: {
      duration: 1.0,
      radius: 74,           // 距屏幕中心的像素半径
      arcWidth: 46,         // 弧线宽度（px）
    },
  },

  /**
   * 地图池（Stage 6）
   * ------------------------------------------------------------------
   * 玩家在大厅「地图池」面板里自行勾选要加入轮换的地图，开局时从勾选的
   * 地图里随机抽一张；只勾一张就固定打那张。选择写入 settings.mapPool，
   * 随云存档跨设备同步。
   *
   * v0.12.43：按用户要求精简为两张图 —— 只保留
   *   nuketown  核弹小镇   双层小楼 + 卡车掩体 · 三线极速对枪
   *   shipment  装卸货场   红箱围场 + 中心田字 · 贴身快打
   * 其余（竞技场 / 沙漠据点 / 集装箱仓库 / 霓虹夜城 / 丛林哨站）已全部下线：
   * 对应的 World 布局函数、主题配色与大厅入口一并移除。
   */
  /** v2.1.2：1v1 单挑联机（Render 对战服务器） */
  duel: {
    serverUrl: 'https://elts-server.onrender.com',
    killTarget: 10,      // 先到 10 杀获胜
    stateHz: 20,         // 状态同步频率
  },

  maps: {
    defaultPool: ['nuketown', 'shipment', 'dust2', 'ascent'],
    list: [
      {
        id: 'nuketown', name: '核弹小镇',
        desc: '双层小楼 + 卡车掩体 · 三线极速对枪（Nuketown 1:1 复刻）',
        theme: 'town', unlocked: true,
        size: { x: 22, z: 34 },                  // 44 × 68 米，长条小镇（中路段外凸到 ±29.3）
        // 侧墙门洞（v0.12.8 中心对称）：e/w 各一份、互为取负 —— 东翼库房在北 ⇄ 西翼库房在南
        // v0.12.13：外侧门洞加宽到 ±(7.4~20.6)，高台（z -20~-8）穿过围墙不再与两侧墙段穿模
        sideGates: {
          // v0.12.20：东翼车棚对面(z≈-4)新开一门洞，玩家可从翼区直接穿围墙进主街；
          // w 侧仍严格为 e 侧取负反序，保持中心对称。
          // v0.12.21：z24.4~27.4 新开门洞 —— 后院通道（z20.9~34）只有北口通库房时
          // 是条死胡同，"库房另一头供绕后的小路"没有出口，这里正式打通到后院。
          e: [[-20.6, -7.4, 0], [-5.2, -2.8, 1], [0, 3, 1], [9, 11, 1], [14, 16.5, 1], [24.4, 27.4, 1]],
          w: [[-27.4, -24.4, 1], [-16.5, -14, 1], [-11, -9, 1], [-3, 0, 1], [2.8, 5.2, 1], [7.4, 20.6, 0]],
        },
        spawn: { x: 0, y: 0.4, z: 31.0, yaw: 0 }, // 南端出生台地（v0.12.13 后移：台缘到木板缓冲 5.6m）
        noSpawnRing: true,                        // 台地自己画阵营色环
      },
      {
        // v0.12.33：按用户给的官方俯视图重排（红箱围场 / 中心田字 / 东西竖箱）
        id: 'shipment', name: '装卸货场',
        desc: '红箱围场 + 中心田字 · 32 米贴身快打（参考 Shipment 平面图）',
        theme: 'industrial', unlocked: true,
        module: 'shipment',        // 走 Map_Shipment.js 的生成器
        openBoundary: true,        // 边界由集装箱围死，不建通用围墙
        size: { x: 16.2, z: 15.0 }, // v0.12.44 同步拉宽东西大道后的实际尺寸（内净 30.0×27.6） // v0.12.42 场地收紧：28.8×28.8（内净 27.6，原 32.8）
        // v0.12.42：场地收紧+南侧叠二楼，玩家出生点移到南侧一楼蓝贯通箱(z=12.6)内；朝西(yaw=π/2)透过西门看场地
        spawn: { x: 0, y: 0.05, z: 12.6, yaw: Math.PI / 2 },
        noSpawnRing: true,         // 地图自己画出生环
      },
      {
        id: 'dust2', name: '沙漠2 (Dust II)',
        desc: 'CS 经典 1:1 复刻 · A 大道 / 中门对狙 / B 洞与 A·B 双包点',
        theme: 'desert', unlocked: true,
        module: 'dust2', openBoundary: true,
        size: { x: 30, z: 30 },
        spawn: { x: -6.5, y: 0.05, z: 26.5, yaw: 0 },
        noSpawnRing: true,
      },
      {
        id: 'ascent', name: '亚海悬城 (Ascent)',
        desc: '无畏契约经典 1:1 复刻 · 阳光中庭 / A 点发电机 / B 点船屋与源能箱',
        theme: 'venice', unlocked: true,
        module: 'ascent', openBoundary: true,
        size: { x: 30, z: 30 },
        spawn: { x: -24.5, y: 0.05, z: 0, yaw: -Math.PI / 2 },
        noSpawnRing: true,
      },
    ],
  },

  /**
   * 模式预留：training / campaign 已可玩，其余保留数据结构，供后续接爆破、
   * 热点争夺等玩法。status='ready' 的大厅可直接点进；'planned' 的置灰占位。
   * 每个模式的规则字段（objective/rounds/scoreLimit）先留空，接入时填即可。
   */
  modes: {
    list: [
      { id: 'training', name: '训练场', desc: '假人靶练习枪法', status: 'ready', objective: 'none' },
      { id: 'campaign', name: '闯关', desc: '机器人波次防守', status: 'ready', objective: 'survive' },
      { id: 'tdm', name: '团队死斗', desc: '5v5 · 人机队友 · 限时击杀竞速', status: 'ready', objective: 'kills', scoreLimit: 30, teamSize: 5 },
      { id: 'search', name: '爆破模式', desc: '安放 / 拆除炸弹', status: 'planned', objective: 'bomb', rounds: 24 },
      { id: 'hotspot', name: '热点争夺', desc: '单点轮换占点积分', status: 'ready', objective: 'capture', scoreLimit: 200 },
      { id: 'domination', name: '据点争夺', desc: '三点控制持续得分', status: 'ready', objective: 'control', scoreLimit: 300 },
      { id: 'zombies', name: '僵尸围城', desc: '无尽波次生存', status: 'planned', objective: 'survive' },
    ],
  },
  lan: { enabled: false, role: null },   // 局域网联机预留
  feedbackPacks: ['default', 'prime', 'gaia', '(更多击杀反馈预留)'],

  /**
   * 性能预算：写死上限，比"感觉不卡"可靠。
   * 阶段 2/3 的子弹、火花、敌人全部按这里的数值建池，超了就丢弃本次生成。
   */
  performance: {
    maxPixelRatio: 2,        // 高 DPI 屏渲染分辨率上限
    maxAliveEnemies: 12,     // 同屏敌人上限（10–15 区间）
    pools: {
      muzzle: 4,             // 枪口火焰
      tracers: 24,           // 子弹拖尾
      impacts: 32,           // 弹孔（Stage 3 用）
      sparks: 60,            // 命中火花（每次命中 4~10 个，所以给得多）
      enemies: 16,           // 敌人（比同屏上限多 4 个做缓冲）
    },
  },
};
