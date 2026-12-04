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

// Upload resume to Supabase Storage
async function uploadResume(file: File): Promise<string> {
  const allowedExtensions = [".pdf", ".doc", ".docx"];
  const fileName = file.name.toLowerCase();
  const extension = allowedExtensions.find((ext) =>
    fileName.endsWith(ext)
  );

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

  return objectPath;
}

// Generate temporary signed URL for admin resume access
async function createResumeSignedUrl(
  resumePath: string
): Promise<string | null> {
  if (!resumePath) return null;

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

// GET: Fetch applications for admin dashboard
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

// POST: Submit application
// Supports JSON and multipart/form-data
export async function POST(req: Request) {
  let uploadedResumePath: string | null = null;
  let uploadedInThisRequest = false;

  try {
    const contentType = req.headers.get("content-type") || "";

    let values: Record<string, string> = {};
    let resume: File | null = null;

    // Handle multipart/form-data
    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();

      for (const key of [
        "careerRoleId",
        "roleTitle",
        "fullName",
        "email",
        "phone",
        "location",
        "experience",
        "expectedCtc",
        "noticePeriod",
        "skills",
        "coverLetter",
        "resumeUrl",
      ]) {
        const value = formData.get(key);
        values[key] =
          typeof value === "string" ? value.trim() : "";
      }

      const resumeValue = formData.get("resume");
      resume = resumeValue instanceof File ? resumeValue : null;
    }

    // Handle application/json
    else if (contentType.includes("application/json")) {
      const body = await req.json();

      for (const key of [
        "careerRoleId",
        "roleTitle",
        "fullName",
        "email",
        "phone",
        "location",
        "experience",
        "expectedCtc",
        "noticePeriod",
        "skills",
        "coverLetter",
        "resumeUrl",
      ]) {
        values[key] =
          body?.[key] === undefined || body?.[key] === null
            ? ""
            : String(body[key]).trim();
      }
    } else {
      return NextResponse.json(
        {
          success: false,
          error:
            "Unsupported Content-Type. Send application/json or multipart/form-data.",
        },
        { status: 415 }
      );
    }

    // Validate mandatory fields
    const requiredFields: Array<[string, string]> = [
      ["fullName", "Full Name"],
      ["email", "Email"],
      ["phone", "Phone"],
      ["roleTitle", "Position"],
      ["location", "Location"],
      ["experience", "Experience"],
      ["skills", "Skills"],
      ["coverLetter", "Cover Letter"],
    ];

    const missingFields = requiredFields
      .filter(([key]) => !values[key])
      .map(([, label]) => label);

    if (missingFields.length > 0) {
      return NextResponse.json(
        {
          success: false,
          error: `Please complete the required fields: ${missingFields.join(", ")}.`,
        },
        { status: 400 }
      );
    }

    // Upload resume or use previously uploaded resume path
    if (resume && resume.size > 0) {
      uploadedResumePath = await uploadResume(resume);
      uploadedInThisRequest = true;
    } else if (values.resumeUrl) {
      uploadedResumePath = values.resumeUrl;
    } else {
      return NextResponse.json(
        {
          success: false,
          error: "Please upload your resume. Resume upload is mandatory.",
        },
        { status: 400 }
      );
    }

    // Save application in Prisma
    const application = await prisma.careerApplication.create({
      data: {
        careerRoleId: values.careerRoleId || null,
        roleTitle: values.roleTitle,
        fullName: values.fullName,
        email: values.email,
        phone: values.phone,
        location: values.location,
        experience: values.experience,
        expectedCtc: values.expectedCtc || null,
        noticePeriod: values.noticePeriod || null,
        skills: values.skills,
        resumeUrl: uploadedResumePath,
        coverLetter: values.coverLetter,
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

    // Cleanup only files uploaded by this request
    if (uploadedResumePath && uploadedInThisRequest) {
      try {
        const { url } = getSupabaseConfig();

        await fetch(`${url}/storage/v1/object/${BUCKET}`, {
          method: "DELETE",
          headers: storageHeaders({
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({
            prefixes: [uploadedResumePath],
          }),
          cache: "no-store",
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

// DELETE: Delete application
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

    // Delete stored resume
    if (
      application.resumeUrl &&
      !isHttpUrl(application.resumeUrl)
    ) {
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

// PATCH: Update application status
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