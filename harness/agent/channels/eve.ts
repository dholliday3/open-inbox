import { type AuthFn, localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { people } from "../lib/people.ts";

/** For the harness only: a request bearing HARNESS_TOKEN signs in as the person x-harness-user names. */
function harnessUser(): AuthFn<Request> {
  return (request) => {
    const token = process.env.HARNESS_TOKEN;
    if (!token || request.headers.get("authorization") !== `Bearer ${token}`) return null;
    const id = request.headers.get("x-harness-user") ?? "";
    const person = Object.hasOwn(people, id) ? people[id as keyof typeof people] : undefined;
    if (!person) return null;
    return {
      authenticator: "harness",
      principalId: id,
      principalType: "user",
      attributes: { email: person.email },
    };
  };
}

export default eveChannel({ auth: [harnessUser(), localDev()] });
