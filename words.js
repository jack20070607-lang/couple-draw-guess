/**
 * 情侣专属本地词库（可随时增删修改，替换成你们的专属回忆！）
 * 每条格式：{ word: '词语', category: '分类提示' }
 */
window.COUPLE_WORDS = [
  { word: '第一次吃火锅的店', category: '共同回忆' },
  { word: '半夜偷偷点烧烤', category: '吃货瞬间' },
  { word: '互相抢最后一口奶茶', category: '情侣日常' },
  { word: '周末赖床不起', category: '居家生活' },
  { word: '牵手散步看晚霞', category: '浪漫时刻' },
  { word: '生气时鼓起的脸颊', category: '可爱瞬间' },
  { word: '一起看恐怖片尖叫', category: '约会日常' },
  { word: '对方睡着流口水', category: '搞笑黑历史' },
  { word: '抓娃娃一次没中', category: '搞笑瞬间' },
  { word: '雨天共撑一把伞', category: '浪漫时刻' },
  { word: '帮对方吹头发', category: '甜蜜日常' },
  { word: '熬夜抢演唱会门票', category: '共同回忆' },
  { word: '纪念日惊喜礼物', category: '重要日子' },
  { word: '睡前视频通话', category: '甜蜜日常' },
  { word: '一起做黑暗料理', category: '厨房灾难' }
];

window.pickRandomWord = function (usedWords, currentWord) {
  const list = window.COUPLE_WORDS || [];
  const usedSet = new Set(usedWords || []);
  let candidates = list.filter(
    (item) => !usedSet.has(item.word) && item.word !== currentWord
  );

  let resetUsed = false;
  if (candidates.length === 0) {
    resetUsed = true;
    candidates = list.filter((item) => item.word !== currentWord);
    if (candidates.length === 0) {
      candidates = list.slice();
    }
  }

  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  const nextUsedWords = resetUsed
    ? [picked.word]
    : [...(usedWords || []), picked.word];

  return {
    word: picked.word,
    category: picked.category,
    nextUsedWords
  };
};
