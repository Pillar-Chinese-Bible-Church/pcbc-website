// Fictional local review data. The public deck illustrates the viewer only.
const slides_url = "https://docs.google.com/presentation/d/e/2PACX-1vRlDl_NuAayz_i9dJCj5Bs3BH5J8o-UYFiGzhr_58GDvdDZjVaFTHM0ruFUxgonwFA96U9g1ri4vc0P/pub?start=false&loop=false&delayms=3000";
const psalms = { zh: "诗篇选读", en: "Selected Psalms" };
const daniel = { zh: "林恩泽", en: "Daniel Lin" };
const grace = { zh: "陈静怡", hant: "陳靜怡", en: "Grace Chen" };
const david = { zh: "周明远", en: "David Zhou" };

function lesson(id, date, zh, en, speaker, series, recording = "ready", slides = true) {
  return {
    id, date, title: { zh, en }, speaker, published: true, recording,
    ...(series && { series }), ...(slides && { slides_url }),
    ...(recording === "ready" && { youtube_id: "preview0001" }),
  };
}

export default { version: 1, items: [
  lesson("good-shepherd", "2026-12-20", "耶和华是我的牧者", "The Lord Is My Shepherd", daniel, psalms, "pending"),
  lesson("lift-my-eyes", "2026-12-13", "我要向山举目", "I Lift My Eyes to the Hills", grace, psalms),
  lesson("hospitality", "2026-12-05", "餐桌上的款待", "Hospitality at the Table", david),
  lesson("prayer", "2026-12-05", "学习祷告", "Learning to Pray", grace, null, "ready", false),
  lesson("still-waters", "2026-11-29", "在安静水边", "Beside Still Waters", daniel, psalms, "unavailable"),
  lesson("sharing", "2026-11-22", "彼此分享", "Sharing with One Another", grace),
  lesson("gratitude", "2026-11-15", "凡事感恩", "Giving Thanks", david),
  lesson("refuge", "2026-11-08", "我们的避难所", "Our Refuge & Strength", daniel, psalms),
  lesson("patience", "2026-11-01", "恒久忍耐", "Learning Patience", grace, null, "ready", false),
  { ...lesson("draft-only", "2027-01-03", "草稿", "Private Draft", david), published: false },
] };
