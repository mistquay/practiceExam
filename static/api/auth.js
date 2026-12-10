// 认证接口
import { get, post } from "./http.js";

export const login = (employeeNo, password) =>
  post("/api/auth/login", { employee_no: employeeNo, password });

export const logout = () => post("/api/auth/logout");

/** 返回当前登录账号及角色；人员类别由用户在练习/考试时自主选择。 */
export const me = () => get("/api/auth/me");

/** 登录用户修改本人密码，同时清除首次改密标记并吊销其他设备会话。 */
export const changePassword = ({ currentPassword, newPassword }) =>
  post("/api/auth/change-password", {
    current_password: currentPassword,
    new_password: newPassword,
  });
