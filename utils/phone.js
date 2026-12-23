import { loginPhone } from "../services/technicianLoginPhone.js";

/** The 10 digits of an Indian mobile number, however it was typed ("+91 98431 22760"). "" when it is not one. */
export function indianMobile(value) {
  const digits = loginPhone(value);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}
