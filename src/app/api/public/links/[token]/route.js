import { NextResponse } from "next/server";
import connectDB from "@/lib/mongodb";
import { LinkPolicy } from "@/utils/files/linkPolicy";
import {
  checkTransferLockout,
  clearFailedAttempts,
  getClientHash,
  registerFailedAttempt,
} from "@/utils/transfers/transferRateLimit";
import { LINK_PASSWORD_MAX_LENGTH } from "@/utils/constants/publicLinkConstants";
import {
  describeLink,
  resolveLink,
  respondWithLinkError,
  setLinkAccessCookie,
} from "@/utils/sharing/publicLinks";

const NO_STORE = { "Cache-Control": "no-store" };

const refuse = (code, message, status) =>
  NextResponse.json({ success: false, code, message }, { status, headers: NO_STORE });

const minutes = (count) => `${count} ${count === 1 ? "minute" : "minutes"}`;

// Public: what the link page shows, with the item itself only once the link is unlocked
export async function GET(request, { params }) {
  try {
    await connectDB();

    const { token } = await params;
    const link = await resolveLink(request, token, { requireUnlocked: false });

    return NextResponse.json({ success: true, link: await describeLink(link) }, { headers: NO_STORE });
  } catch (error) {
    return respondWithLinkError(error, "Get public link");
  }
}

// POST { password }: checks the link password and grants access through a cookie scoped to this link
export async function POST(request, { params }) {
  try {
    await connectDB();

    const { token } = await params;
    const link = await resolveLink(request, token, { requireUnlocked: false });

    // A link with no password, or one already unlocked, needs nothing more
    if (link.isUnlocked) {
      return NextResponse.json({ success: true, link: await describeLink(link) }, { headers: NO_STORE });
    }

    // The transfer lockout counts per item and client, so a locked client cannot keep guessing
    const clientHash = getClientHash(request);
    const lockout = await checkTransferLockout(link.item._id, clientHash);

    if (lockout.isLocked) {
      return refuse("LOCKED_OUT", `Too many attempts. Try again in ${minutes(lockout.minutesLeft)}.`, 429);
    }

    const { password } = await request.json().catch(() => ({}));

    if (typeof password !== "string" || !password) {
      return refuse("PASSWORD_REQUIRED", "Password is required", 400);
    }

    const isValid =
      password.length <= LINK_PASSWORD_MAX_LENGTH && (await LinkPolicy.checkLinkPassword(link.shareLink, password));

    if (!isValid) {
      const attempt = await registerFailedAttempt(link.item._id, clientHash);

      return attempt.isLocked
        ? refuse("LOCKED_OUT", `Too many attempts. Try again in ${minutes(attempt.minutesLeft)}.`, 429)
        : refuse(
            "WRONG_PASSWORD",
            `Incorrect password. ${attempt.attemptsLeft} ${attempt.attemptsLeft === 1 ? "attempt" : "attempts"} left.`,
            401
          );
    }

    await clearFailedAttempts(link.item._id, clientHash);

    const response = NextResponse.json(
      { success: true, link: await describeLink({ ...link, isUnlocked: true }) },
      { headers: NO_STORE }
    );

    return setLinkAccessCookie(response, token, link.shareLink);
  } catch (error) {
    return respondWithLinkError(error, "Unlock public link");
  }
}