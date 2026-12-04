
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET = "career-resumes";
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

function getSupabaseConfig() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase Storage environment variables are missing.");
  }

  return {
    url: SUPABASE_URL.replace(/\/$/, ""),
    key: SUPABASE_SERVICE_ROLE_KEY,
  };
}

function storageHeaders(extra: Record<string, string> = {}) {
  const { key } = getSupabaseConfig();

  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    ...extra,
  };
}

function isHttpUrl(value: string) {
  return /^https?:\/\//i.test(value);
}

// Upload the actual resume file to Supabase Storage.
async function uploadResume(file: File): Promise<string> {
  const allowedExtensions = [".pdf", ".doc", ".docx"];
  const fileName = file.name.toLowerCase();
  const extension = allowedExtensions.find((ext) => fileName.endsWith(ext));

  if (!extension) {
    throw new Error("Only PDF, DOC, and DOCX resumes are allowed.");
  }

  if (file.size <= 0 || file.size > MAX_FILE_SIZE) {
    throw new Error("Resume must be smaller than 10 MB.");
  }

  const { url } = getSupabaseConfig();

  const safeName = file.name
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(-100);

  const objectPath = `applications/${Date.now()}-${crypto.randomUUID()}-${safeName}`;

  const uploadResponse = await fetch(
    `${url}/storage/v1/object/${BUCKET}/${objectPath
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
    {
      method: "POST",
      headers: storageHeaders({
        "Content-Type": file.type || "application/octet-stream",
        "x-upsert": "false",
      }),
      body: await file.arrayBuffer(),
      cache: "no-store",
    }
  );

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text();
    console.error("Supabase resume upload error:", errorText);
    throw new Error("Resume upload failed. Please try again.");
  }

  // Store this path in Prisma, not a temporary signed URL.
  return objectPath;
}

// Generate a temporary URL for an admin to view/download a resume.
async function createResumeSignedUrl(resumePath: string): Promise<string | null> {
  if (!resumePath) return null;

  // Support old applications that already contain a full URL.
  if (isHttpUrl(resumePath)) return resumePath;

  const { url } = getSupabaseConfig();

  const signResponse = await fetch(
    `${url}/storage/v1/object/sign/${BUCKET}/${resumePath
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
    {
      method: "POST",
      headers: storageHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ expiresIn: 60 * 60 }),
      cache: "no-store",
    }
  );

  if (!signResponse.ok) {
    console.error(
      "Supabase signed URL error:",
      await signResponse.text()
    );
    return null;
  }

  const result = await signResponse.json();

  if (!result.signedURL) return null;

  return result.signedURL.startsWith("http")
    ? result.signedURL
    : `${url}${result.signedURL.startsWith("/") ? "" : "/"}${result.signedURL}`;
}

// GET: Fetch applications for the admin dashboard.
export async function GET() {
  try {
    const applications = await prisma.careerApplication.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        careerRole: true,
      },
    });

    const applicationsWithResumeLinks = await Promise.all(
      applications.map(async (application) => {
        const resumePath = application.resumeUrl;

        let resumeUrl: string | null = null;

        if (resumePath) {
          try {
            resumeUrl = await createResumeSignedUrl(resumePath);
          } catch (error) {
            console.error("Resume URL generation error:", error);
          }
        }

        return {
          ...application,
          resumePath,
          resumeUrl,
        };
      })
    );

    return NextResponse.json({
      success: true,
      applications: applicationsWithResumeLinks,
    });
  } catch (error: any) {
    console.error("Fetch applications error:", error);

    return NextResponse.json(
      {
        success: false,
        applications: [],
        error: error?.message || "Failed to fetch applications.",
      },
      { status: 500 }
    );
  }
}

// POST: Submit application and upload resume.
export async function POST(req: Request) {
  let uploadedResumePath: string | null = null;

  try {
    const formData = await req.formData();

    const careerRoleId = String(formData.get("careerRoleId") || "");
    const roleTitle = String(formData.get("roleTitle") || "");
    const fullName = String(formData.get("fullName") || "");
    const email = String(formData.get("email") || "");
    const phone = String(formData.get("phone") || "");
    const location = String(formData.get("location") || "");
    const experience = String(formData.get("experience") || "");
    const expectedCtc = String(formData.get("expectedCtc") || "");
    const noticePeriod = String(formData.get("noticePeriod") || "");
    const skills = String(formData.get("skills") || "");
    const coverLetter = String(formData.get("coverLetter") || "");

    const resume = formData.get("resume");

    if (!fullName.trim() || !email.trim() || !phone.trim() || !roleTitle.trim()) {
      return NextResponse.json(
        {
          success: false,
          error: "Full Name, Email, Phone, and Position are required.",
        },
        { status: 400 }
      );
    }

    if (!(resume instanceof File) || resume.size === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Please upload your resume. Resume upload is mandatory.",
        },
        { status: 400 }
      );
    }

    // Upload first. If the database insert fails, remove the uploaded file.
    uploadedResumePath = await uploadResume(resume);

    const application = await prisma.careerApplication.create({
      data: {
        careerRoleId: careerRoleId.trim() || null,
        roleTitle: roleTitle.trim(),
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        location: location.trim() || null,
        experience: experience.trim() || null,
        expectedCtc: expectedCtc.trim() || null,
        noticePeriod: noticePeriod.trim() || null,
        skills: skills.trim() || null,
        resumeUrl: uploadedResumePath,
        coverLetter: coverLetter.trim() || null,
        status: "New",
      },
    });

    return NextResponse.json(
      {
        success: true,
        message: "Application submitted successfully.",
        application: {
          ...application,
          resumePath: uploadedResumePath,
        },
      },
      { status: 201 }
    );
  } catch (error: any) {
    console.error("Submit application error:", error);

    // Clean up uploaded file if database creation failed.
    if (uploadedResumePath) {
      try {
        const { url } = getSupabaseConfig();

        await fetch(`${url}/storage/v1/object/${BUCKET}`, {
          method: "DELETE",
          headers: storageHeaders({
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ prefixes: [uploadedResumePath] }),
        });
      } catch (cleanupError) {
        console.error("Resume cleanup error:", cleanupError);
      }
    }

    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Failed to submit application.",
      },
      { status: 500 }
    );
  }
}

// DELETE: Delete an application.
export async function DELETE(req: Request) {
  try {
    const { id } = await req.json();

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Missing application ID." },
        { status: 400 }
      );
    }

    const application = await prisma.careerApplication.findUnique({
      where: { id },
    });

    if (!application) {
      return NextResponse.json(
        { success: false, error: "Application not found." },
        { status: 404 }
      );
    }

    await prisma.careerApplication.delete({
      where: { id },
    });

    // Remove the stored resume as well.
    if (application.resumeUrl && !isHttpUrl(application.resumeUrl)) {
      try {
        const { url } = getSupabaseConfig();

        await fetch(`${url}/storage/v1/object/${BUCKET}`, {
          method: "DELETE",
          headers: storageHeaders({
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({
            prefixes: [application.resumeUrl],
          }),
        });
      } catch (storageError) {
        console.error("Resume deletion error:", storageError);
      }
    }

    return NextResponse.json({
      success: true,
      message: "Application deleted successfully.",
    });
  } catch (error: any) {
    console.error("Delete application error:", error);

    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Failed to delete application.",
      },
      { status: 500 }
    );
  }
}

// PATCH: Update application status.
export async function PATCH(req: Request) {
  try {
    const { id, status } = await req.json();

    if (!id || !status) {
      return NextResponse.json(
        { success: false, error: "Missing ID or status." },
        { status: 400 }
      );
    }

    const updated = await prisma.careerApplication.update({
      where: { id },
      data: { status },
    });

    return NextResponse.json({
      success: true,
      application: updated,
    });
  } catch (error: any) {
    console.error("Update application status error:", error);

    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Failed to update application.",
      },
      { status: 500 }
    );
  }
}
