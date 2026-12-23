import sermonUi from "./sermonUi.js";

const translations = {
  "zh-Hans": {
    resources: "主日资源", title: "成人主日学", intro: "观看成人主日学课程录像，查阅课件。",
    latest: "最新课程", past: "过往课程", empty: "课程发布后，您可以在这里查看课件和录像。", noPast: "暂无过往课程。",
    watch: "观看录像", details: "课程详情", view: "查看课件", slides: "课件", open: "在新窗口打开",
    recording: "课程录像", pending: "录像将于课后发布。", unavailable: "本课没有录像。",
    play: "播放课程录像", playNote: "点击播放后加载 YouTube 播放器。", back: "返回成人主日学",
    newer: "较新课程", older: "更早课程", pagination: "过往课程分页",
    search: { label: "搜索课程", placeholder: "标题、讲员或系列", count: "找到 {count} 堂课", empty: "没有符合条件的课程。", more: "显示更多课程" },
    preview: "本地预览 · 课程、讲员、课件和视频均为示例，视频无法播放。",
  },
  "zh-Hant": {
    resources: "主日資源", title: "成人主日學", intro: "觀看成人主日學課程錄影，查閱課件。",
    latest: "最新課程", past: "過往課程", empty: "課程發布後，您可以在這裡查看課件和錄影。", noPast: "暫無過往課程。",
    watch: "觀看錄影", details: "課程詳情", view: "查看課件", slides: "課件", open: "在新視窗開啟",
    recording: "課程錄影", pending: "錄影將於課後發布。", unavailable: "本課沒有錄影。",
    play: "播放課程錄影", playNote: "點擊播放後載入 YouTube 播放器。", back: "返回成人主日學",
    newer: "較新課程", older: "更早課程", pagination: "過往課程分頁",
    search: { label: "搜尋課程", placeholder: "標題、講員或系列", count: "找到 {count} 堂課", empty: "沒有符合條件的課程。", more: "顯示更多課程" },
    preview: "本機預覽 · 課程、講員、課件和影片均為範例，影片無法播放。",
  },
  en: {
    resources: "Sunday Resources", title: "Adult Sunday School", intro: "Watch Adult Sunday School recordings and explore lesson slides.",
    latest: "Latest lesson", past: "Past lessons", empty: "Lesson slides and recordings will appear here when published.", noPast: "No past lessons yet.",
    watch: "Watch Lesson", details: "Lesson Details", view: "View Slides", slides: "Lesson slides", open: "Open slides",
    recording: "Recording", pending: "The recording will be posted after class.", unavailable: "No recording is available for this lesson.",
    play: "Play lesson", playNote: "Select play to load the YouTube player.", back: "Back to Adult Sunday School",
    newer: "Newer lesson", older: "Older lesson", pagination: "Past lessons pagination",
    search: { label: "Search lessons", placeholder: "Title, speaker, or series", count: "Matching lessons ({count})", empty: "No lessons match your search.", more: "Show more lessons" },
    preview: "Local preview · Fictional lessons and speakers, sample slides and video placeholders. Videos won’t play.",
  },
};

export default Object.fromEntries(Object.entries(translations).map(([code, copy]) => {
  const { speaker, youtube, page, previousPage, nextPage, pageStatus, search } = sermonUi[code];
  return [code, { speaker, youtube, page, previousPage, nextPage, pageStatus, ...copy,
    search: { allSpeakers: search.allSpeakers, clear: search.clear, ...copy.search } }];
}));
