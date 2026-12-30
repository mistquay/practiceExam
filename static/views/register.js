// 自助注册：验证码仅以服务器生成的 PNG 展示，答案不在客户端保存。
// 先读注册状态：暂停时只显示提示；需要邀请码时多一个「小口令」输入框（对外不说邀请码），
// 注册链接带 ?k= 时自动填好。后端同样校验。
import { get, post } from "../api/http.js";
import { h, mount, loading, errorBox, authBrand } from "../components/dom.js";
import { createMascot, MASCOT_NAME } from "../components/mascot.js";

// 暂停注册时的说法：每次打开随机一条，都只说「现在进不来，过阵子再试」，不说原因、不承诺时间
const PAUSED_TITLES = ["稍等一下下", "这会儿有点忙", "先喘口气", "晚点再来好吗"];
const PAUSED_LINES = [
  "服务器正在埋头干活，新账号的位置暂时腾不出来，过阵子再来看看吧。",
  "这会儿来刷题的人有点多，{n}忙得团团转，新同学先缓一缓，晚些再来。",
  "线路有点忙，新账号得等一等，过段时间再来试试。",
  "机房的风扇转得飞快，咱们先让它喘口气，回头再来注册吧。",
  "{n}今天加班加到冒汗了，新同学的报到先往后放一放，过阵子再来敲门。",
  "系统负载有点高，先让大家把题刷顺，注册的事晚些再说，记得回来看看。",
  "{n}电量告急，正在充电，过一阵子再来找它吧。",
  "大家都在认真刷题，{n}一个人有点顾不过来，新账号请稍后再来。",
];
const PAUSED_STATES = ["busy", "nap", "tired"];
const CODE_LINES = [
  "这里要对一句小口令才能进门，口令找管理员要。",
  "填上管理员给你的小口令，就能进来一起刷题。",
  "进门暗号在管理员那儿，问一声就有。",
];
const POKE = {
  paused: ["哎呀，在忙呢！", "别戳啦，正搬砖", "嘿嘿，痒～", "收到！再等等哈"],
  open: ["你好呀！", "欢迎欢迎～", "填好就能开练啦"],
  code: ["口令找管理员要哦", "暗号对上就放行～", "我在门口等你"],
};
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const fill = (text) => text.replaceAll("{n}", MASCOT_NAME);

function paused(view) {
  let at = Math.floor(Math.random() * PAUSED_STATES.length);
  const mascot = createMascot({ state: PAUSED_STATES[at], pokeLines: POKE.paused });
  // 忙碌、打盹、擦汗轮着来，9 秒换一次
  const timer = setInterval(() => mascot.setState(PAUSED_STATES[(at = (at + 1) % PAUSED_STATES.length)]), 9000);
  mount(view, h("div", { class: "register-wrap" }, mascot.el,
    h("section", { class: "card login-card register-card" },
      authBrand(),
      h("h1", { class: "card-title" }, "注册账号"),
      h("p", { class: "reg-title" }, pick(PAUSED_TITLES)),
      h("p", { class: "reg-line", role: "status" }, fill(pick(PAUSED_LINES))),
      h("ul", { class: "reg-tips" }, h("li", null, "已经有账号的同事，照常登录就好"), h("li", null, "过阵子再来这一页看看")),
      h("p", { class: "hint" }, "已有账号？", h("a", { href: "#/login" }, "返回登录")))));
  return () => { clearInterval(timer); mascot.dispose(); };
}

export async function render(view, ctx) {
  mount(view, loading());
  let status;
  try {
    status = await get("/api/auth/registration");
  } catch (err) {
    mount(view, errorBox(err));
    return;
  }
  if (!status.accepting) return paused(view);
  return renderForm(view, ctx, status.invite_required);
}

function renderForm(view, { navigate, query }, inviteRequired) {
  let challengeId = "";
  let imageUrl = "";
  let disposed = false;
  let busy = false;
  let pausedCleanup = null;
  const mascot = createMascot({ state: inviteRequired ? "wait" : "hello", pokeLines: inviteRequired ? POKE.code : POKE.open });
  const helloTimer = setTimeout(() => mascot.say(inviteRequired ? "这次要对个小口令哦" : `嗨，我是${MASCOT_NAME}，填好就能开练！`, 3200), 450);
  const username = h("input", { class: "input", name: "employee_no", autocomplete: "username", required: true,
    minlength: 3, maxlength: 32, pattern: "[A-Za-z0-9](?:[A-Za-z0-9_]|-){2,31}", "aria-describedby": "username-help" });
  const password = h("input", { class: "input", type: "password", name: "password", autocomplete: "new-password",
    required: true, minlength: 8, maxlength: 72, "aria-describedby": "password-help",
    // 输密码时小插眯眼不偷看
    onfocus: () => mascot.setState("shy"), onblur: () => mascot.setState(inviteRequired ? "wait" : "hello") });
  const confirm = h("input", { class: "input", type: "password", name: "confirm_password", autocomplete: "new-password", required: true });
  const invite = inviteRequired ? h("input", { class: "input", name: "invite_code", autocomplete: "off",
    required: true, maxlength: 32, "aria-describedby": "invite-help", value: query.get("k") || "" }) : null;
  const code = h("input", { class: "input", name: "captcha", inputmode: "numeric", autocomplete: "off",
    required: true, pattern: "[0-9]{4}", maxlength: 4, "aria-describedby": "captcha-help" });
  const image = h("img", { alt: "四位数字验证码", width: 152, height: 52 });
  const refresh = h("button", { type: "button", class: "btn btn-ghost captcha-refresh", onclick: () => refreshCode() },
    image, h("span", null, "换一张"));
  const message = h("div", { class: "form-message", role: "alert" });
  const captchaMessage = h("p", { class: "hint", role: "status" });
  const submit = h("button", { type: "submit", class: "btn btn-primary btn-block", disabled: true }, "注册账号");

  async function refreshCode() {
    if (busy || disposed) return;
    busy = true;
    refresh.disabled = true;
    submit.disabled = true;
    const oldId = challengeId;
    challengeId = "";
    code.value = "";
    captchaMessage.textContent = "正在加载验证码…";
    try {
      const response = await fetch(`/api/auth/captcha${oldId ? `?replace=${encodeURIComponent(oldId)}` : ""}`, {
        cache: "no-store", credentials: "same-origin",
      });
      if (!response.ok) {
        const retry = response.headers.get("Retry-After");
        throw new Error(response.status === 429 ? `当前注册人数较多，请${retry ? ` ${retry} 秒后` : "稍后"}再试。` : "验证码加载失败，请点击换一张重试。");
      }
      const blob = await response.blob();
      if (disposed) return;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
      challengeId = response.headers.get("X-Captcha-ID") || "";
      captchaMessage.textContent = "";
    } catch (err) {
      if (!disposed) captchaMessage.textContent = err.message;
    } finally {
      busy = false;
      refresh.disabled = false;
      submit.disabled = !challengeId;
    }
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (!challengeId || busy) return;
    message.textContent = "";
    if (password.value !== confirm.value) {
      message.textContent = "两次输入的密码不一致，请重新确认。";
      confirm.focus();
      return;
    }
    busy = true;
    submit.disabled = true;
    refresh.disabled = true;
    submit.textContent = "正在注册…";
    try {
      const result = await post("/api/auth/register", {
        employee_no: username.value, password: password.value, captcha_id: challengeId, captcha: code.value,
        ...(invite ? { invite_code: invite.value } : {}),
      });
      password.value = confirm.value = "";
      if (!disposed) navigate(`/login?registered=1&username=${encodeURIComponent(result.employee_no)}`);
    } catch (err) {
      if (err.status === 503) {
        disposed = true;
        if (imageUrl) URL.revokeObjectURL(imageUrl);
        clearTimeout(helloTimer);
        mascot.dispose();
        pausedCleanup = paused(view);
        return;
      }
      if (!disposed) message.textContent = `${err.message}。请填写新的验证码后重试。`;
      if (invite && /小口令/.test(err.message)) {
        // 口令不对：小插摇头，输入框抖一下，提示照常写在下方
        mascot.setState("oops");
        mascot.shake();
        invite.classList.remove("shake");
        void invite.offsetWidth;
        invite.classList.add("shake");
        setTimeout(() => { if (!disposed) mascot.setState("wait"); }, 1600);
      }
      busy = false;
      await refreshCode();
    } finally {
      busy = false;
      submit.textContent = "注册账号";
      submit.disabled = !challengeId;
      refresh.disabled = false;
    }
  }

  mount(view, h("div", { class: "register-wrap" }, mascot.el, h("section", { class: "card login-card register-card" },
    authBrand(),
    h("h1", { class: "card-title" }, "注册账号"),
    h("p", { class: "reg-line" }, inviteRequired ? pick(CODE_LINES) : "注册好就能按自己的岗位刷题、做模拟考试。"),
    h("form", { class: "form", onsubmit: onSubmit },
      h("label", { class: "field" }, h("span", null, "用户名"), username),
      h("p", { class: "hint", id: "username-help" }, "3–32位字母、数字、下划线或短横线，以字母或数字开头。"),
      h("label", { class: "field" }, h("span", null, "密码"), password),
      h("p", { class: "hint", id: "password-help" }, "至少8位，包含字母和数字，不含空格。"),
      h("label", { class: "field" }, h("span", null, "确认密码"), confirm),
      invite && h("label", { class: "field" }, h("span", null, "小口令"), invite),
      invite && h("p", { class: "hint", id: "invite-help" }, "现在要对一句小口令才能注册，口令找管理员要，不区分大小写。"),
      h("label", { class: "field" }, h("span", null, "图形验证码"), code),
      refresh, h("div", { id: "captcha-help" }, captchaMessage), message, submit),
    h("p", { class: "hint" }, "已有账号？", h("a", { href: "#/login" }, "返回登录")))));
  refreshCode();
  username.focus();
  return () => {
    disposed = true;
    clearTimeout(helloTimer);
    mascot.dispose();
    pausedCleanup?.();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    password.value = confirm.value = "";
  };
}
