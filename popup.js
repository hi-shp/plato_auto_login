document.addEventListener("DOMContentLoaded", () => {
    const fields = {
        userId: document.getElementById("userId"),
        userPw: document.getElementById("userPw"),
        popupToggle: document.getElementById("popupToggle"),
        platoPopupClose: document.getElementById("platoPopupClose"),
        platoCalendarToggle: document.getElementById("platoCalendarToggle"),
        hjsId: document.getElementById("hjsId"),
        hjsPw: document.getElementById("hjsPw"),
        hjsToggle: document.getElementById("hjsToggle"),
        hjsPopupClose: document.getElementById("hjsPopupClose"),
        bbitsId: document.getElementById("bbitsId"),
        bbitsPw: document.getElementById("bbitsPw"),
        bbitsToggle: document.getElementById("bbitsToggle"),
        bbitsPopupClose: document.getElementById("bbitsPopupClose"),
        bbitsCalendarToggle: document.getElementById("bbitsCalendarToggle")
    };

    const edited = new Set();
    let restored = false;
    chrome.storage.local.get(Object.keys(fields), (data) => {
        Object.keys(fields).forEach(key => {
            if (!fields[key] || edited.has(key)) return;
            if (fields[key].type === "checkbox") {
                // platoCalendarToggle 및 bbitsCalendarToggle은 기본값이 true
                if (key === "platoCalendarToggle" || key === "bbitsCalendarToggle") {
                    fields[key].checked = data[key] !== false;
                } else {
                    fields[key].checked = !!data[key];
                }
            } else {
                fields[key].value = data[key] || "";
            }
        });
        restored = true;
    });

    const save = () => {
        const saveData = {};
        (restored ? Object.keys(fields) : [...edited]).forEach(key => {
            if (!fields[key]) return;
            saveData[key] = fields[key].type === "checkbox" ? fields[key].checked : fields[key].value;
        });
        chrome.storage.local.set(saveData);
    };

    const showStatus = (checkboxEl) => {
        const statusEl = checkboxEl.closest('.checkbox-group').querySelector('.status-msg');
        if (statusEl) {
            statusEl.classList.add("show");
            setTimeout(() => statusEl.classList.remove("show"), 1000);
        }
    };

    ["userId", "userPw", "hjsId", "hjsPw", "bbitsId", "bbitsPw"].forEach(key => {
        const update = () => {
            edited.add(key);
            const targets = key === "userId" ? ["hjsId", "bbitsId"] :
                key === "userPw" ? ["hjsPw", "bbitsPw"] : [];
            targets.forEach(target => {
                if (fields[target]) fields[target].value = fields[key].value;
                edited.add(target);
            });
            save();
        };
        fields[key]?.addEventListener("input", update);
        fields[key]?.addEventListener("change", update);
    });

    Object.keys(fields).forEach(key => {
        if (fields[key] && fields[key].type === "checkbox") {
            fields[key].addEventListener("change", () => {
                edited.add(key);
                save();
                showStatus(fields[key]);
            });
        }
    });

    const setupEyeEffect = (btnId, inputEl) => {
        const btn = document.getElementById(btnId);
        if (!btn || !inputEl) return;
        const eyeOn = btn.querySelector(".eye-on");
        const eyeOff = btn.querySelector(".eye-off");
        btn.addEventListener("mouseenter", () => {
            inputEl.type = "text";
            eyeOn.style.display = "block";
            eyeOff.style.display = "none";
        });
        btn.addEventListener("mouseleave", () => {
            inputEl.type = "password";
            eyeOn.style.display = "none";
            eyeOff.style.display = "block";
        });
    };
    setupEyeEffect("togglePlatoPw", fields.userPw);
    setupEyeEffect("toggleHjsPw", fields.hjsPw);
    setupEyeEffect("toggleBbitsPw", fields.bbitsPw);

    document.getElementById("githubLink")?.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: "https://github.com/hi-shp/plato_auto_login" });
    });
    document.getElementById("webstoreLink")?.addEventListener("click", (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: "https://chromewebstore.google.com/detail/plato-%EC%9E%90%EB%8F%99-%EB%A1%9C%EA%B7%B8%EC%9D%B8/alfanhjkmennhlhicpinigkgkifknamm" });
    });
});
