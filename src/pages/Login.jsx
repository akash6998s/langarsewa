import { useState, useEffect, useCallback } from "react";
import { signInWithEmailAndPassword, signOut } from "firebase/auth";
import { auth, db } from "../firebase";
import { doc, getDoc, updateDoc, arrayUnion } from "firebase/firestore";
import { useNavigate, Link } from "react-router-dom";
import Particles from "react-tsparticles";
import { loadSlim } from "tsparticles-slim";
import LoadData from "../components/LoadData";
import { theme } from "../theme";

// Icons
import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";

async function fetchPublicIp(timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch("https://api.ipify.org?format=json", {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ip || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function detectFallbackOs(userAgent = "") {
  const ua = userAgent.toLowerCase();
  if (ua.includes("windows nt 10.0")) return { platform: "Windows", version: "10/11" };
  if (ua.includes("android")) return { platform: "Android", version: null };
  if (ua.includes("iphone") || ua.includes("ipad")) return { platform: "iOS", version: null };
  if (ua.includes("mac os x")) return { platform: "macOS", version: null };
  if (ua.includes("linux")) return { platform: "Linux", version: null };
  return { platform: "Unknown", version: null };
}

async function collectDeviceDetails(uid, email) {
  const nav = typeof navigator !== "undefined" ? navigator : null;
  const scr = typeof screen !== "undefined" ? screen : null;
  const userAgent = nav?.userAgent || null;
  const fallbackOs = detectFallbackOs(userAgent || "");

  let model = null;
  let osPlatform = fallbackOs.platform;
  let osVersion = fallbackOs.version;
  let mobile = /mobile|android|iphone|ipad/i.test(userAgent || "");

  if (nav?.userAgentData?.getHighEntropyValues) {
    try {
      const hints = await nav.userAgentData.getHighEntropyValues([
        "model",
        "platform",
        "platformVersion",
        "mobile",
      ]);
      model = hints.model || null;
      osPlatform = hints.platform || nav.userAgentData.platform || osPlatform;
      osVersion = hints.platformVersion || osVersion;
      mobile = hints.mobile ?? nav.userAgentData.mobile ?? mobile;
    } catch {
      // Ignore Client Hints errors
    }
  }

  const ip = (await fetchPublicIp()) || "unavailable";

  return {
    loggedInAt: new Date().toISOString(),
    uid,
    email,
    ip,
    osPlatform,
    osVersion,
    model,
    deviceName: model || osPlatform || "Unknown Device",
    deviceType: mobile ? "Mobile" : "Desktop/Laptop",
    userAgent,
    language: nav?.language || null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    screen: scr ? `${scr.width}x${scr.height}` : null,
  };
}

function normalizeOs(entry) {
  const platform = (entry?.osPlatform || entry?.platform || "unknown")
    .toString()
    .trim()
    .toLowerCase();
  const version = (entry?.osVersion || entry?.platformVersion || "")
    .toString()
    .trim()
    .toLowerCase();
  return `${platform}|${version}`;
}

async function saveLoginHistoryToFirestore(approvedMember, deviceDetails) {
  const rollNumber =
    approvedMember?.rollNumber ??
    approvedMember?.rol_number ??
    approvedMember?.roll_no ??
    approvedMember?.id;

  if (!rollNumber) {
    console.warn("loginHistory skipped: rollNumber missing", approvedMember);
    return;
  }

  const memberRef = doc(db, "members", String(rollNumber));
  const snap = await getDoc(memberRef);

  if (!snap.exists()) {
    console.warn(`loginHistory skipped: members/${rollNumber} not found`);
    return;
  }

  const existingHistory = Array.isArray(snap.data()?.loginHistory)
    ? snap.data().loginHistory
    : [];

  const currentOs = normalizeOs(deviceDetails);
  const currentIp = (deviceDetails.ip || "unavailable").trim();

  // Same IP AND same OS ho to skip; IP ya OS me se kuch bhi change ho to save
  const alreadyExistsSameIpAndOs = existingHistory.some((item) => {
    const existingIp = (item?.ip || "unavailable").trim();
    return existingIp === currentIp && normalizeOs(item) === currentOs;
  });

  if (alreadyExistsSameIpAndOs) {
    console.log("loginHistory skipped: same IP and same OS");
    return;
  }

  await updateDoc(memberRef, {
    loginHistory: arrayUnion(deviceDetails),
  });

  console.log("loginHistory saved in Firestore:", deviceDetails);
}

function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const navigate = useNavigate();

  // Particles Initialization
  const particlesInit = useCallback(async (engine) => {
    await loadSlim(engine);
  }, []);

  useEffect(() => {
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";

    try {
      const storedMember = localStorage.getItem("loggedInMember");
      if (storedMember) {
        const memberData = JSON.parse(storedMember);
        if (memberData.email && memberData.password) {
          setEmail(memberData.email);
          setPassword(memberData.password);
        }
      }
    } catch (error) {
      console.log("Storage error:", error);
      localStorage.removeItem("loggedInMember");
    }

    return () => {
      document.body.style.overflow = "auto";
      document.documentElement.style.overflow = "auto";
    };
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    setErrorMessage("");

    try {
      // Step 1: Firebase Auth
      const res = await signInWithEmailAndPassword(auth, email, password);

      // Step 2: Check Pending Status (Firestore)
      const pendingSnap = await getDoc(doc(db, "users", res.user.uid));
      if (pendingSnap.exists()) {
        setErrorMessage("Access denied. Your account is pending admin approval.");
        await signOut(auth);
        return;
      }

      // Step 3: Verify with Local Database (allMembers)
      const allMembers = JSON.parse(localStorage.getItem("allMembers")) || [];
      const approvedMember = allMembers.find(
        (member) => member.email === email && member.password === password
      );

      if (!approvedMember) {
        setErrorMessage("Profile not verified. Please contact the administrator.");
        await signOut(auth);
        return;
      }

      // Step 4: Save device details to Firestore loginHistory (no sessionStorage)
      try {
        const deviceDetails = await collectDeviceDetails(
          res.user.uid,
          res.user.email || email
        );
        await saveLoginHistoryToFirestore(approvedMember, deviceDetails);
      } catch (historyErr) {
        console.log("Firestore loginHistory error:", historyErr);
      }

      // Step 5: Success Logic
      localStorage.setItem("loggedInMember", JSON.stringify(approvedMember));
      navigate("/home", { replace: true });
    } catch (err) {
      console.log(err);
      setErrorMessage("Authentication failed. Please check your credentials.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative min-h-screen w-full flex items-center justify-center p-6 bg-white overflow-hidden">
      <Particles
        id="tsparticles"
        init={particlesInit}
        options={{
          particles: {
            color: { value: theme.colors.primary },
            links: {
              color: theme.colors.primary,
              distance: 150,
              enable: true,
              opacity: 0.1,
              width: 1,
            },
            move: { enable: true, speed: 0.8 },
            number: { value: 40 },
            opacity: { value: 0.2 },
            size: { value: 2 },
          },
        }}
        className="absolute inset-0 z-0"
      />

      <LoadData />

      <div className="relative z-10 w-full max-w-sm animate-fadeIn">
        <div className="bg-white rounded-[3rem] p-10 border border-slate-100 shadow-[0_30px_100px_rgba(0,0,0,0.08)] hover:shadow-[0_30px_100px_rgba(0,0,0,0.12)] transition-shadow duration-500">
          <div className="text-center mb-10">
            <div className="mb-4 inline-block p-1">
              <img
                src="/logo.png"
                alt="Logo"
                className="w-25 h-25 object-contain mx-auto"
                onError={(e) => {
                  e.target.style.display = "none";
                  e.target.parentNode.innerHTML = `<div class="w-16 h-16 rounded-2xl flex items-center justify-center text-white text-2xl font-black mx-auto" style="background:${theme.colors.primary}">L</div>`;
                }}
              />
            </div>
            <h2
              className="text-2xl font-black tracking-tight"
              style={{ color: theme.colors.primary, fontFamily: theme.fonts.heading }}
            >
              Member Login
            </h2>
            <p className="text-slate-400 text-[12px] font-bold uppercase tracking-[0.2em] mt-2">
              सुदर्शन सेना भोजन वितरण
            </p>
          </div>

          {errorMessage && (
            <div
              className="mb-6 p-3 rounded-xl text-[11px] font-bold text-center border animate-shake"
              style={{
                backgroundColor: theme.colors.dangerLight,
                color: theme.colors.danger,
                borderColor: theme.colors.danger + "20",
              }}
            >
              {errorMessage}
            </div>
          )}

          <form onSubmit={handleLogin} className="flex flex-col gap-5">
            <div className="space-y-4">
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Email Address"
                disabled={loading}
                className="w-full px-6 py-4 rounded-2xl border border-slate-100 outline-none transition-all text-sm font-semibold bg-slate-50/50 focus:bg-white focus:ring-4 focus:border-orange-500/20 shadow-sm"
                style={{
                  color: theme.colors.neutralDark,
                  "--tw-ring-color": `${theme.colors.primary}10`,
                }}
              />

              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Password"
                  disabled={loading}
                  className="w-full px-6 py-4 rounded-2xl border border-slate-100 outline-none transition-all text-sm font-semibold bg-slate-50/50 focus:bg-white focus:ring-4 focus:border-orange-500/20 shadow-sm pr-12"
                  style={{
                    color: theme.colors.neutralDark,
                    "--tw-ring-color": `${theme.colors.primary}10`,
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-4 top-1/2 -translate-y-1/2 transition-colors hover:scale-110 active:scale-95"
                  style={{ color: theme.colors.primaryLight }}
                >
                  {showPassword ? (
                    <VisibilityOff fontSize="small" />
                  ) : (
                    <Visibility fontSize="small" />
                  )}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-4 rounded-2xl text-[13px] font-bold uppercase tracking-widest text-white shadow-[0_10px_20px_rgba(249,115,22,0.3)] active:scale-95 hover:brightness-110 transition-all flex justify-center items-center mt-2"
              style={{ backgroundColor: theme.colors.primary }}
            >
              {loading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                "Sign In to Account"
              )}
            </button>
          </form>

          <div className="mt-8 pt-6 border-t border-slate-50 text-center">
            <p className="text-[12px] font-medium text-slate-400">
              Don't have an account?
              <Link
                to="/signup"
                className="ml-1.5 font-black hover:underline underline-offset-4"
                style={{ color: theme.colors.primary }}
              >
                Register Here
              </Link>
            </p>
          </div>
        </div>
      </div>

      <style>{`
        .animate-fadeIn { animation: fadeIn 0.8s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
        .animate-shake { animation: shake 0.4s ease-in-out; }
        @keyframes fadeIn {
          from { opacity: 0; transform: translateY(20px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes shake {
          0%, 100% { transform: translateX(0); }
          25% { transform: translateX(-5px); }
          75% { transform: translateX(5px); }
        }
      `}</style>
    </div>
  );
}

export default Login;
