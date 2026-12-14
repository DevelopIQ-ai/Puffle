/** Field recognition shared by private form filling and credential protection. */
export const LOGIN_CREDENTIAL_FIELDS_SOURCE = String.raw`
const codeField = input => input.autocomplete === 'one-time-code' || /^(?:code|otp|passcode|verification[_-]?code)$/i.test(input.name || input.id);
const passwordField = input => input.type === 'password' || input.autocomplete === 'current-password';
`;
